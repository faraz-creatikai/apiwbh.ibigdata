import prisma from "../config/prismaClient.js";
import ApiError from "../utils/ApiError.js";
import { outreachCalling } from "../utils/outreachCallingClient.js";
import { processOutreachCallWebhook } from "../utils/outreachCallWebhook.js";
import { getCustomerAccessFilter } from "./controller.customer.js";
import { toWaNumber } from "../utils/phone.js";
import { getLeadContext } from "../utils/leadContext.js";

const seesAll = (a) => a.isSuperAdmin || a.role === "administrator";

const fail = (err, next) =>
  next(err instanceof ApiError ? err : new ApiError(500, err.message));

// GET /api/outreach-calling/voices
export const getCallingVoices = async (_req, res, next) => {
  try {
    const result = await outreachCalling.getVoices();
    res.json({ success: true, data: result.data });
  } catch (err) {
    fail(err, next);
  }
};

// POST /api/outreach-calling/agents
export const createCallingAgent = async (req, res, next) => {
  try {
    const {
      name,
      language,
      ttsVoiceId,
      llmModel,
      greetingMessage,
      systemPrompt,
      maxCallDurationSec,
      transferNumber,
      transferAfterSec,
      leadFields,
    } = req.body;

    if (!name || !systemPrompt) {
      return next(new ApiError(400, "name and systemPrompt are required"));
    }

    const result = await outreachCalling.createAgent({
      createdByAdminId: req.admin.id,
      createdByAdminName: req.admin.name || req.admin.email || "CRM Admin",
      name,
      language,
      ttsVoiceId,
      llmModel,
      greetingMessage,
      systemPrompt,
      // call control (blank/undefined = feature off; validated by the Outreach server)
      maxCallDurationSec,
      transferNumber,
      transferAfterSec,
      leadFields,
    });

    res.status(201).json({ success: true, data: result.data });
  } catch (err) {
    fail(err, next);
  }
};

// GET /api/outreach-calling/agents
export const listCallingAgents = async (req, res, next) => {
  try {
    const { activeOnly } = req.query;
    const result = await outreachCalling.listAgents({
      ...(activeOnly && { activeOnly }),
    });
    res.json({ success: true, data: result.data });
  } catch (err) {
    fail(err, next);
  }
};

// PATCH /api/outreach-calling/agents/:id
export const updateCallingAgent = async (req, res, next) => {
  try {
    const result = await outreachCalling.updateAgent(req.params.id, req.body);
    res.json({ success: true, data: result.data });
  } catch (err) {
    fail(err, next);
  }
};

// DELETE /api/outreach-calling/agents/:id
export const deleteCallingAgent = async (req, res, next) => {
  try {
    await outreachCalling.deleteAgent(req.params.id);
    res.json({ success: true, message: "Voice agent deleted" });
  } catch (err) {
    fail(err, next);
  }
};

// POST /api/outreach-calling/calls/start
// Accepts either { customerId, agentId, mode } OR { recipientName, recipientPhone, agentId, mode }
export const startOutreachCall = async (req, res, next) => {
  try {
    const {
      customerId,
      recipientName,
      recipientPhone,
      agentId,
      mode = "AI",
      batchId,
      batchName,
    } = req.body;

    let finalName = recipientName?.trim() || null;
    let finalPhone = recipientPhone ? String(recipientPhone).trim() : null;

    if (customerId) {
      // only customers this admin is allowed to see
      const customer = await prisma.customer.findFirst({
        where: { AND: [await getCustomerAccessFilter(req.admin), { id: customerId }] },
        select: { id: true, customerName: true, ContactNumber: true, CountryCode: true },
      });
      if (!customer) {
        return next(new ApiError(404, "Customer not found"));
      }
      finalName = finalName || customer.customerName;
      finalPhone =
        finalPhone || (customer.ContactNumber ? toWaNumber(customer.ContactNumber, customer.CountryCode) : null);
    }

    if (!finalPhone) {
      return next(new ApiError(400, "recipientPhone or valid customerId is required"));
    }

    // customerId has passed the access check above; a typed number gets no details
    const leadContext = await getLeadContext(agentId, customerId);

    const result = await outreachCalling.startCall({
      initiatedByAdminId: req.admin.id,
      initiatedByAdminName: req.admin.name || req.admin.email || "CRM Admin",
      externalCustomerId: customerId || null,
      recipientName: finalName,
      recipientPhone: finalPhone,
      agentId: agentId || null,
      mode,
      batchId: batchId || null,
      batchName: batchName || null,
      leadContext,
    });

    res.status(201).json({
      success: true,
      data: result.data,
      wsUrl: result.wsUrl,
    });
  } catch (err) {
    fail(err, next);
  }
};

// GET /api/outreach-calling/calls
export const listOutreachCalls = async (req, res, next) => {
  try {
    const { customerId, batchId, status, limit } = req.query;

    const result = await outreachCalling.listCalls({
      // Non-admin users only see calls initiated by themselves
      ...(!seesAll(req.admin) && { initiatedByAdminId: req.admin.id }),
      ...(customerId && { externalCustomerId: customerId }),
      ...(batchId && { batchId }),
      ...(status && { status }),
      ...(limit && { limit }),
    });

    res.json({ success: true, data: result.data });
  } catch (err) {
    fail(err, next);
  }
};

// GET /api/outreach-calling/calls/report
export const getOutreachCallReport = async (req, res, next) => {
  try {
    const { page, limit, startDate, endDate, status, sortOrder, agentId, mode, search, customerId, batchId } = req.query;

    const result = await outreachCalling.getCallReport({
      // Non-admin users only see calls initiated by themselves
      ...(!seesAll(req.admin) && { initiatedByAdminId: req.admin.id }),
      ...(customerId && { externalCustomerId: customerId }),
      ...(batchId && { batchId }),
      ...(page && { page }),
      ...(limit && { limit }),
      ...(startDate && { startDate }),
      ...(endDate && { endDate }),
      ...(status && { status }),
      ...(sortOrder && { sortOrder }),
      ...(agentId && { agentId }),
      ...(mode && { mode }),
      ...(search && { search }),
    });

    res.json(result);
  } catch (err) {
    fail(err, next);
  }
};

// GET /api/outreach-calling/calls/:id
export const getOutreachCallDetails = async (req, res, next) => {
  try {
    const result = await outreachCalling.getCall(req.params.id);
    const call = result.data;

    if (!seesAll(req.admin) && call.initiatedByAdminId !== String(req.admin.id)) {
      return next(new ApiError(403, "Access denied to this call log"));
    }

    res.json({ success: true, data: call });
  } catch (err) {
    fail(err, next);
  }
};


// POST /api/outreach-calling/webhook (Public callback from Outreach Calling server)
/* export const handleOutreachWebhook = async (req, res) => {
  try {
    const incomingKey = req.headers["x-api-key"];
    if (
      process.env.OUTREACH_TENANT_KEY &&
      incomingKey !== process.env.OUTREACH_TENANT_KEY
    ) {
      return res.status(401).json({ success: false, message: "Unauthorized webhook" });
    }

    console.log("[Outreach Webhook] RECEIVED:", JSON.stringify(req.body, null, 2));

    const {
      event,
      callId,
      externalCustomerId,
      externalCallId,
      tenantId,
      status,
      mode,
      durationSec,
      transcript,
      summary,
      recordingUrl,
      notes,
      estimatedCostInr,
      recipientName,
      recipientPhone,
      initiatedByAdminId,
      initiatedByAdminName,
      batchId,
      batchName,
      agentId,
      agent,
      createdAt,
      updatedAt,
    } = req.body;

    // Optional: auto-log a follow-up note on the Customer when call completes
    // if (event === "call.completed" && externalCustomerId && Array.isArray(transcript)) { ... }

    return res.json({ success: true });
  } catch (err) {
    console.error("[Outreach Webhook Error]:", err.message);
    return res.status(500).json({ success: false });
  }
}; */



// =====================================================================================
// controllers/controller.outreachCalling.js
// 1) ADD this import at the top:
//      import { processOutreachCallWebhook } from "../utils/outreachCallWebhook.js";
// 2) REPLACE your existing handleOutreachWebhook with the one below.
// 3) ADD the three new controllers (settings + logs) at the bottom of the file.
// =====================================================================================

// POST /api/outreach-calling/webhook (Public callback from Outreach Calling server)
export const handleOutreachWebhook = async (req, res) => {
  try {
    const incomingKey = req.headers["x-api-key"];
    if (
      process.env.OUTREACH_TENANT_KEY &&
      incomingKey !== process.env.OUTREACH_TENANT_KEY
    ) {
      return res.status(401).json({ success: false, message: "Unauthorized webhook" });
    }

    console.log("[Outreach Webhook] RECEIVED:", JSON.stringify(req.body, null, 2));

    // Answer immediately (the calling server must not wait for AI / WhatsApp / email), then work in the background
    res.json({ success: true });

    processOutreachCallWebhook(req.body).catch((err) =>
      console.error("[Outreach Webhook] processing error:", err.message)
    );
  } catch (err) {
    console.error("[Outreach Webhook Error]:", err.message);
    if (!res.headersSent) return res.status(500).json({ success: false });
  }
};

// ---------------------------------------------------------------------------
// Per-admin webhook settings (what to send after a call, on which channel)
// ---------------------------------------------------------------------------
const WEBHOOK_OUTCOMES = ["NO_ANSWER", "NO_CONVERSATION", "CONVERSATION", "INTERESTED", "CALLBACK", "NOT_INTERESTED"];

const DEFAULT_WEBHOOK_SETTING = {
  isEnabled: false,
  whatsappBaileysEnabled: false,
  whatsappMetaEnabled: false,
  emailEnabled: false,
  useAi: false,
  minDurationSec: 20,
  minCallerTurns: 2,
  rules: [],
};

// GET /api/outreach-calling/webhook-settings
export const getWebhookSettings = async (req, res, next) => {
  try {
    const setting = await prisma.outreachCallWebhookSetting.findUnique({
      where: { adminId: req.admin.id },
      include: {
        rules: {
          include: {
            whatsappBaileysTemplate: { select: { id: true, name: true, status: true } },
            whatsappMetaTemplate: { select: { id: true, name: true, status: true } },
            emailTemplate: { select: { id: true, name: true, status: true } },
          },
        },
      },
    });
    res.json({
      success: true,
      data: setting || { adminId: req.admin.id, ...DEFAULT_WEBHOOK_SETTING },
      outcomes: WEBHOOK_OUTCOMES,
    });
  } catch (err) {
    fail(err, next);
  }
};

// PUT /api/outreach-calling/webhook-settings
// body: { isEnabled, whatsappBaileysEnabled, whatsappMetaEnabled, emailEnabled, useAi, minDurationSec, minCallerTurns,
//         rules: [{ outcome, whatsappBaileysTemplateId, whatsappMetaTemplateId, emailTemplateId }] }
export const saveWebhookSettings = async (req, res, next) => {
  try {
    const adminId = req.admin.id;
    const b = req.body || {};
    const rules = Array.isArray(b.rules) ? b.rules : [];

    const seen = new Set();
    for (const r of rules) {
      if (!WEBHOOK_OUTCOMES.includes(r.outcome)) {
        return next(new ApiError(400, `Invalid outcome: ${r.outcome}`));
      }
      if (seen.has(r.outcome)) return next(new ApiError(400, `Duplicate rule for outcome ${r.outcome}`));
      seen.add(r.outcome);
    }

    // templates must exist and be of the right type
    const checkTemplate = async (id, type) => {
      if (!id) return null;
      const t = await prisma.template.findUnique({ where: { id }, select: { id: true, type: true } });
      if (!t) throw new ApiError(404, `Template not found: ${id}`);
      if (String(t.type).toLowerCase() !== type) throw new ApiError(400, `Template ${id} is not a ${type} template`);
      return t.id;
    };
    const cleanRules = [];
    for (const r of rules) {
      cleanRules.push({
        outcome: r.outcome,
        whatsappBaileysTemplateId: await checkTemplate(r.whatsappBaileysTemplateId, "whatsapp"),
        whatsappMetaTemplateId: await checkTemplate(r.whatsappMetaTemplateId, "whatsapp"),
        emailTemplateId: await checkTemplate(r.emailTemplateId, "email"),
      });
    }

    // Meta channel needs a connected official WhatsApp account
    if (b.whatsappMetaEnabled) {
      const metaCfg = await prisma.whatsAppMetaConfig.findUnique({ where: { adminId } });
      if (!metaCfg) return next(new ApiError(400, "Connect the official WhatsApp (Meta) account before enabling this channel"));
    }

    const data = {
      isEnabled: !!b.isEnabled,
      whatsappBaileysEnabled: !!b.whatsappBaileysEnabled,
      whatsappMetaEnabled: !!b.whatsappMetaEnabled,
      emailEnabled: !!b.emailEnabled,
      useAi: !!b.useAi,
      minDurationSec: Math.max(0, parseInt(b.minDurationSec ?? 20, 10) || 0),
      minCallerTurns: Math.max(0, parseInt(b.minCallerTurns ?? 2, 10) || 0),
    };

    const saved = await prisma.$transaction(async (tx) => {
      const setting = await tx.outreachCallWebhookSetting.upsert({
        where: { adminId },
        update: data,
        create: { adminId, ...data },
      });
      await tx.outreachCallWebhookRule.deleteMany({ where: { settingId: setting.id } });
      if (cleanRules.length) {
        await tx.outreachCallWebhookRule.createMany({
          data: cleanRules.map((r) => ({ ...r, settingId: setting.id })),
        });
      }
      return tx.outreachCallWebhookSetting.findUnique({ where: { id: setting.id }, include: { rules: true } });
    });

    res.json({ success: true, data: saved });
  } catch (err) {
    fail(err, next);
  }
};

// GET /api/outreach-calling/webhook-logs?limit=50
export const listWebhookLogs = async (req, res, next) => {
  try {
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const logs = await prisma.outreachCallWebhookLog.findMany({
      where: { adminId: req.admin.id },
      orderBy: { createdAt: "desc" },
      take: limit,
    });
    res.json({ success: true, data: logs });
  } catch (err) {
    fail(err, next);
  }
};




//incoming call forwarding settings


// GET /api/outreach-calling/incoming-forward
export const getIncomingForward = async (_req, res, next) => {
  try {
    const result = await outreachCalling.getIncomingForward();
    res.json({ success: true, data: result.data });
  } catch (err) {
    fail(err, next);
  }
};

const adminOnlyError = (req) =>
  seesAll(req.admin) ? null : new ApiError(403, "Unauthorized");

// POST /api/outreach-calling/incoming-forward   body: { name, number, isActive? }
export const createIncomingForward = async (req, res, next) => {
  try {
    const denied = adminOnlyError(req);
    if (denied) return next(denied);
    const { name, number, isActive } = req.body || {};
    const result = await outreachCalling.createIncomingForward({ name, number, isActive: !!isActive });
    res.status(201).json({ success: true, data: result.data });
  } catch (err) {
    fail(err, next);
  }
};

// PATCH /api/outreach-calling/incoming-forward/:id   body: { name?, number?, isActive? }
export const updateIncomingForward = async (req, res, next) => {
  try {
    const denied = adminOnlyError(req);
    if (denied) return next(denied);
    const payload = {};
    for (const k of ["name", "number", "isActive"]) {
      if (req.body?.[k] !== undefined) payload[k] = req.body[k];
    }
    const result = await outreachCalling.updateIncomingForward(req.params.id, payload);
    res.json({ success: true, data: result.data });
  } catch (err) {
    fail(err, next);
  }
};

// DELETE /api/outreach-calling/incoming-forward/:id
export const deleteIncomingForward = async (req, res, next) => {
  try {
    const denied = adminOnlyError(req);
    if (denied) return next(denied);
    await outreachCalling.deleteIncomingForward(req.params.id);
    res.json({ success: true, message: "Number deleted" });
  } catch (err) {
    fail(err, next);
  }
};

// GET /api/outreach-calling/incoming-forward/logs?limit=50
export const listIncomingForwardLogs = async (req, res, next) => {
  try {
    const { limit } = req.query;
    const result = await outreachCalling.listIncomingForwardLogs({ ...(limit && { limit }) });
    res.json({ success: true, data: result.data });
  } catch (err) {
    fail(err, next);
  }
};

// ---------------------------------------------------------------------------
// Usage + provider balances (admins only: balances are account-wide)
// ---------------------------------------------------------------------------

// GET /api/outreach-calling/usage?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD
export const getOutreachUsage = async (req, res, next) => {
  try {
    const denied = adminOnlyError(req);
    if (denied) return next(denied);
    const { startDate, endDate } = req.query;
    const result = await outreachCalling.getUsage({ startDate, endDate });
    res.json(result);
  } catch (err) {
    fail(err, next);
  }
};

// POST /api/outreach-calling/usage/balance   body: { provider: "sarvam" | "bakbak", balanceInr }
// balanceInr = the total balance shown on the provider dashboard now, not the top-up amount
export const saveOutreachBalance = async (req, res, next) => {
  try {
    const denied = adminOnlyError(req);
    if (denied) return next(denied);
    const { provider, balanceInr } = req.body || {};
    const result = await outreachCalling.saveBalance({ provider, balanceInr });
    res.status(201).json({ success: true, data: result.data });
  } catch (err) {
    fail(err, next);
  }
};

// GET + PUT /api/outreach-calling/keys (admins only). Full keys are never returned or logged.
export const getOutreachKeys = async (req, res, next) => {
  try {
    const denied = adminOnlyError(req);
    if (denied) return next(denied);
    const result = await outreachCalling.getKeys();
    res.json({ success: true, data: result.data });
  } catch (err) {
    fail(err, next);
  }
};

export const saveOutreachKeys = async (req, res, next) => {
  try {
    const denied = adminOnlyError(req);
    if (denied) return next(denied);
    const { sarvamKey, bakbakKey } = req.body || {};
    const result = await outreachCalling.saveKeys({ sarvamKey, bakbakKey });
    res.json({ success: true, data: result.data });
  } catch (err) {
    fail(err, next);
  }
};