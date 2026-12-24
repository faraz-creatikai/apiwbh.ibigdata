// controllers/controller.outreachCallingStats.js
// Read-only call results for calling campaign runs.
import prisma from "../config/prismaClient.js";
import ApiError from "../utils/ApiError.js";
import { outreachCalling } from "../utils/outreachCallingClient.js";
import { ownedWhere } from "./controller.outreachCampaign.js";

const fail = (err, next) => next(err instanceof ApiError ? err : new ApiError(500, err.message));

const outcomeOf = (log, call) => {
  if (log.status !== "sent") return log.status; // failed | skipped
  if (!call) return "unknown";
  if (call.status === "QUEUED" || call.status === "IN_PROGRESS") return "in_progress";
  if (call.status === "FAILED") return "failed";
  if (/voicemail|automated message/i.test(call.notes || "")) return "voicemail";
  return call.status === "COMPLETED" && call.durationSec > 0 ? "answered" : "no_answer";
};

const rowsFor = async (runId) => {
  const where = { runId, channel: "ai_calling" };
  const [logs, sent] = await Promise.all([
    prisma.outreachCampaignLog.findMany({ where, orderBy: { createdAt: "asc" } }),
    prisma.channelMessage.findMany({ where, select: { customerId: true, providerMessageId: true } }),
  ]);
  const callIds = new Map(sent.filter((m) => m.providerMessageId).map((m) => [m.customerId, m.providerMessageId]));
  const ids = [...callIds.values()];
  const calls = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    const r = await outreachCalling.listCalls({ ids: ids.slice(i, i + 100).join(","), limit: 200 });
    for (const c of r.data) calls.set(c.id, c);
  }
  const customers = await prisma.customer.findMany({
    where: { id: { in: logs.map((l) => l.customerId) } },
    select: { id: true, customerName: true, ContactNumber: true },
  });
  const byId = new Map(customers.map((c) => [c.id, c]));

  return logs.map((l) => {
    const call = calls.get(callIds.get(l.customerId));
    return {
      id: l.id,
      name: byId.get(l.customerId)?.customerName || "Unknown customer",
      phone: byId.get(l.customerId)?.ContactNumber || "",
      outcome: outcomeOf(l, call),
      detail: l.detail,
      callId: call?.id || null,
      durationSec: call?.durationSec || 0,
      costInr: Number(call?.estimatedCostInr) || 0,
      notes: call?.notes || null,
      recordingUrl: call?.recordingUrl || null,
    };
  });
};

const statsOf = (rows) => {
  const s = { answered: 0, no_answer: 0, voicemail: 0, failed: 0, skipped: 0, in_progress: 0, unknown: 0, talkSeconds: 0, costInr: 0 };
  for (const r of rows) {
    s[r.outcome]++;
    s.costInr += r.costInr;
    if (r.outcome === "answered") s.talkSeconds += r.durationSec;
  }
  return s;
};

const ownedCampaign = async (req) => {
  const c = await prisma.outreachCampaign.findFirst({
    where: { id: req.params.campaignId, ...ownedWhere(req.admin) },
    select: { id: true },
  });
  if (!c) throw new ApiError(404, "Campaign not found");
  return c;
};

// GET /campaign-stats/:campaignId?page=&limit=
export const getCallingRuns = async (req, res, next) => {
  try {
    const { id: campaignId } = await ownedCampaign(req);
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(10, Math.max(1, parseInt(req.query.limit) || 5));
    const [total, runs] = await Promise.all([
      prisma.outreachCampaignRun.count({ where: { campaignId } }),
      prisma.outreachCampaignRun.findMany({ where: { campaignId }, orderBy: { startedAt: "desc" }, skip: (page - 1) * limit, take: limit }),
    ]);
    const data = [];
    for (const run of runs) data.push({ ...run, stats: statsOf(await rowsFor(run.id)) });
    res.json({ success: true, total, data });
  } catch (err) {
    fail(err, next);
  }
};

// GET /campaign-stats/:campaignId/runs/:runId
export const getCallingRun = async (req, res, next) => {
  try {
    const { id: campaignId } = await ownedCampaign(req);
    const run = await prisma.outreachCampaignRun.findFirst({ where: { id: req.params.runId, campaignId } });
    if (!run) throw new ApiError(404, "Run not found");
    const rows = await rowsFor(run.id);
    res.json({ success: true, data: { ...run, stats: statsOf(rows), rows } });
  } catch (err) {
    fail(err, next);
  }
};