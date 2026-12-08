import prisma from "../config/prismaClient.js";
import ApiError from "../utils/ApiError.js";
import { outreachCalling } from "../utils/outreachCallingClient.js";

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
      const customer = await prisma.customer.findUnique({
        where: { id: customerId },
        select: { id: true, customerName: true, ContactNumber: true },
      });
      if (!customer) {
        return next(new ApiError(404, "Customer not found"));
      }
      finalName = finalName || customer.customerName;
      finalPhone = finalPhone || customer.ContactNumber;
    }

    if (!finalPhone) {
      return next(new ApiError(400, "recipientPhone or valid customerId is required"));
    }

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
export const handleOutreachWebhook = async (req, res) => {
  try {
    const incomingKey = req.headers["x-api-key"];
    if (
      process.env.OUTREACH_TENANT_KEY &&
      incomingKey !== process.env.OUTREACH_TENANT_KEY
    ) {
      return res.status(401).json({ success: false, message: "Unauthorized webhook" });
    }

    const {
      event,
      callId,
      externalCustomerId,
      status,
      durationSec,
      transcript,
      estimatedCostInr,
    } = req.body;

    console.log(`[Outreach Webhook] ${event} | callId=${callId} | status=${status} | duration=${durationSec}s`);

    // Optional: auto-log a follow-up note on the Customer when call completes
    // if (event === "call.completed" && externalCustomerId && Array.isArray(transcript)) { ... }

    return res.json({ success: true });
  } catch (err) {
    console.error("[Outreach Webhook Error]:", err.message);
    return res.status(500).json({ success: false });
  }
};