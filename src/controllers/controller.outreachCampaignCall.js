// controllers/controller.outreachCampaignCall.js
//
// The "ai_calling" channel of a campaign run: one call at a time, the next starts after the previous one ends.
// Used only when CAMPAIGN_AI_CALLS=true in .env. Run a single server instance.
import prisma from "../config/prismaClient.js";
import { outreachCalling } from "../utils/outreachCallingClient.js";
import { toWaNumber } from "../utils/phone.js";
import { getLeadContext } from "../utils/leadContext.js";

const POLL_MS = 5000;
const CALL_TIMEOUT_MS = 20 * 60_000;
const HANGUP_WAIT_MS = 120_000;
const MAX_CONSECUTIVE_FAILS = 5;

const num = (v, d) => (v === undefined || v === "" || !Number.isFinite(Number(v)) ? d : Number(v));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const inCallingHours = () => {
    const hour = new Date(Date.now() + 330 * 60_000).getUTCHours(); // IST
    return hour >= num(process.env.CAMPAIGN_START_HOUR, 10) && hour < num(process.env.CAMPAIGN_END_HOUR, 19);
};

export const aiCallsEnabled = () => true;

export const liveCallRuns = new Set(); // runs still calling: the stale-run monitor leaves them alone

// one call at a time across all campaigns
let queue = Promise.resolve();
const oneAtATime = (fn) => {
    const result = queue.then(fn);
    queue = result.catch(() => { });
    return result;
};

const waitForEnd = async (callId) => {
    const started = Date.now();
    while (Date.now() - started < CALL_TIMEOUT_MS) {
        await sleep(POLL_MS);
        const call = (await outreachCalling.getCall(callId).catch(() => null))?.data;
        if (!call) continue;
        if (call.status === "NO_ANSWER") return `No answer: ${call.notes || "no reason received"}`;
        if (call.status === "FAILED") return `Call failed: ${call.notes || "no reason received"}`;
        // COMPLETED can appear while a transferred call is still live; the phone charge arrives at real hang-up
        const waited = Date.now() - new Date(call.updatedAt).getTime() > HANGUP_WAIT_MS;
        // the transcript check makes sure the call's notes are saved before they are read
        if (call.status === "COMPLETED" && ((call.telephonyCostInr != null && call.transcript) || waited)) {
            if (/voicemail|automated message/i.test(call.notes || "")) return "Voicemail / machine";
            return `Answered, ${call.durationSec || 0}s`;
        }
    }
    return "No call end received";
};

export const callCustomers = async ({ run, campaign, customers, counts, snapshot, isCancelled }) => {
    liveCallRuns.add(run.id);
    try {
        const owner = await prisma.admin.findUnique({ where: { id: campaign.createdById }, select: { name: true } });
        // customers already logged for this run are not called again (used after a restart)
        const done = new Set(
            (await prisma.outreachCampaignLog.findMany({ where: { runId: run.id, channel: "ai_calling" }, select: { customerId: true } })).map((l) => l.customerId)
        );
        const seen = new Set();
        let fails = 0;
        let stop = null;

        const save = async (customerId, status, detail) => {
            counts.ai_calling[status]++;
            const row = await prisma.outreachCampaignLog.create({ data: { runId: run.id, customerId, channel: "ai_calling", status, detail } });
            await prisma.outreachCampaignRun.update({ where: { id: run.id }, data: { summary: snapshot() } });
            return row;
        };

        for (const c of customers) {
            const phone = c.ContactNumber ? toWaNumber(c.ContactNumber, c.CountryCode) : "";
            const duplicate = !!phone && seen.has(phone);
            if (phone) seen.add(phone);
            if (done.has(c.id)) continue;

            while (!stop && !(await isCancelled()) && !inCallingHours()) await sleep(60_000);
            if (!stop && (await isCancelled())) stop = "The run was cancelled";
            if (stop) { await save(c.id, "skipped", stop); continue; }
            if (!phone) { await save(c.id, "skipped", "No valid phone number"); continue; }
            if (duplicate) { await save(c.id, "skipped", "Duplicate phone number"); continue; }

            await oneAtATime(async () => {
                if (await isCancelled()) { stop = "The run was cancelled"; return save(c.id, "skipped", stop); }
                let callId;
                try {
                    const result = await outreachCalling.startCall({
                        initiatedByAdminId: campaign.createdById,
                        initiatedByAdminName: owner?.name || "Campaign",
                        externalCustomerId: c.id,
                        recipientName: c.customerName,
                        recipientPhone: phone,
                        agentId: campaign.aiAgentId,
                        mode: "AI",
                        batchId: campaign.id,
                        batchName: campaign.name,
                        runId: run.id,
                        leadContext: await getLeadContext(campaign.aiAgentId, c.id),
                    });
                    callId = result.data.id;
                } catch (err) {
                    const msg = String(err.message).slice(0, 300);
                    await save(c.id, "failed", msg);
                    if (++fails >= MAX_CONSECUTIVE_FAILS) stop = `Stopped after ${fails} failures in a row: ${msg}`;
                    return;
                }
                fails = 0;
                const row = await save(c.id, "sent", "Calling");
                const outcome = await waitForEnd(callId);
                await prisma.outreachCampaignLog.update({ where: { id: row.id }, data: { detail: outcome } });
            });
        }
    } finally {
        liveCallRuns.delete(run.id);
    }
};

// After a server restart: carry on calling the runs that were still going
export const resumeCallRuns = async (getCustomers) => {
    if (!aiCallsEnabled()) return;
    const runs = await prisma.outreachCampaignRun.findMany({ where: { status: "running" }, include: { campaign: true } });
    for (const run of runs) {
        const { campaign } = run;
        const channels = Array.isArray(campaign.channels) ? campaign.channels : [];
        if (!channels.includes("ai_calling") || !campaign.aiAgentId || run.summary?.notRun?.includes("ai_calling")) continue;
        liveCallRuns.add(run.id);
        (async () => {
            const customers = await getCustomers(campaign);
            const logs = await prisma.outreachCampaignLog.findMany({ where: { runId: run.id }, select: { channel: true, status: true } });
            const counts = {};
            for (const channel of channels.filter((ch) => !run.summary?.notRun?.includes(ch))) counts[channel] = { sent: 0, failed: 0, skipped: 0 };
            for (const l of logs) if (counts[l.channel]) counts[l.channel][l.status]++;
            const snapshot = () => ({ ...counts, notRun: run.summary?.notRun || [], unavailableCustomers: run.summary?.unavailableCustomers || 0 });
            const isCancelled = async () =>
                (await prisma.outreachCampaignRun.findUnique({ where: { id: run.id }, select: { status: true } }))?.status === "cancelled";

            await callCustomers({ run, campaign, customers, counts, snapshot, isCancelled });

            const unfinished = Object.entries(counts).some(([ch, n]) => ch !== "ai_calling" && n.sent + n.failed + n.skipped < run.totalCustomers);
            await prisma.outreachCampaignRun.update({
                where: { id: run.id },
                data: {
                    status: (await isCancelled()) ? "cancelled" : "completed",
                    summary: snapshot(),
                    finishedAt: new Date(),
                    ...(unfinished && { error: "A server restart interrupted email / WhatsApp sending. Calls were completed." }),
                },
            });
        })()
            .catch((e) => console.error("resume of campaign calls failed:", e.message))
            .finally(() => liveCallRuns.delete(run.id));
    }
};