import prisma from "../config/prismaClient.js";
import { toWaNumber } from "./phone.js";
import { sendEmail } from "../config/mailer.js"; //                       
import { getDynamicAIContext } from "../config/aiClientFactory.js";
import { executeDynamicPrompt, safeJsonParse } from "../ai/agent.js";
import { sendMetaTemplateMessage } from "../controllers/controller.whatsappMeta.js";
import { sendBaileysWhatsApp } from "../config/twilio.js";




// Cheap + fast model for the transcript step (used when no master key is configured in the DB; change freely)
const AI_DEFAULT_PROVIDER = "GEMINI";
const AI_DEFAULT_MODEL = "gemini-2.0-flash";

const AI_OUTCOMES = ["INTERESTED", "CALLBACK", "NOT_INTERESTED", "CONVERSATION"];
const CONVERSATION_FAMILY = ["CONVERSATION", "INTERESTED", "CALLBACK", "NOT_INTERESTED"];

const escapeHtml = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// {{customerName}} -> value. Unknown variables become empty text (never print the raw {{tag}} to a customer).
const renderTemplate = (text, vars, { html = false } = {}) =>
  String(text || "").replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, key) => {
    const hit = Object.keys(vars).find((k) => k.toLowerCase() === key.toLowerCase());
    const v = hit ? vars[hit] : "";
    return html ? escapeHtml(v) : String(v ?? "");
  });

const looksLikeHtml = (s) => /<\/?[a-z][\s\S]*>/i.test(String(s || ""));

// ---------- who was called ----------
const findCustomer = async (call) => {
  if (call.externalCustomerId) {
    const c = await prisma.customer.findUnique({ where: { id: String(call.externalCustomerId) } }).catch(() => null);
    if (c) return c;
  }
  const last10 = String(call.recipientPhone || "").replace(/\D/g, "").slice(-10);
  if (last10.length < 10) return null;
  return prisma.customer.findFirst({ where: { ContactNumber: { endsWith: last10 } } });
};

// ---------- rule-based outcome (no AI, no cost) ----------
const basicOutcome = (call, setting) => {
  const transcript = Array.isArray(call.transcript) ? call.transcript : [];
  const callerTurns = transcript.filter((t) => t.role === "user").length;
  const duration = Number(call.durationSec || 0);
  const notes = String(call.notes || "");

  if (["NO_ANSWER", "FAILED"].includes(String(call.status)) || duration === 0) return "NO_ANSWER";
  if (/voicemail|automated message|no person on the line/i.test(notes)) return "NO_ANSWER"; // reached a machine, not a person
  if (duration < setting.minDurationSec || callerTurns < setting.minCallerTurns) return "NO_CONVERSATION";
  return "CONVERSATION";
};

// ---------- optional AI step: ONE small JSON call per real conversation ----------
const compactTranscript = (transcript) => {
  const lines = (Array.isArray(transcript) ? transcript : []).map(
    (t) => `${t.role === "user" ? "Caller" : "Agent"}: ${String(t.text || "").trim()}`
  );
  return lines.join("\n").slice(-8000); // cap the cost: only the last ~8000 characters
};

const aiAnalyse = async (call) => {
  try {
    const { client, model, provider } = await getDynamicAIContext(AI_DEFAULT_PROVIDER, AI_DEFAULT_MODEL);
    const prompt = `You analyse a phone call between an AI calling agent and a customer.
The transcript is automatic speech-to-text: it contains mistakes (names, places, numbers are often wrong).
Return ONLY a JSON object with these keys:
{
  "outcome": "INTERESTED" | "CALLBACK" | "NOT_INTERESTED" | "CONVERSATION",
  "visitDay": string|null,
  "visitTime": string|null,
  "requirement": string|null,
  "summary": string|null,
  "leadTemperature": "hot" | "warm" | "cold",
}
Rules:
- INTERESTED = wants to proceed / agreed to a visit or next step. CALLBACK = asked to be called later. NOT_INTERESTED = clearly declined. CONVERSATION = anything else.
- Use ONLY what the caller clearly said or confirmed. If unsure, use null. Never guess numbers, places or times.
- "requirement" and "summary": one short sentence each, in the language the caller used.
- leadTemperature: hot = wants to proceed or agreed to a next step, warm = engaged or asked for a callback, cold = declined.
- Voicemail, call screening and other recorded messages are NOT the customer. If no real person spoke, outcome is "CONVERSATION" and leadTemperature is null.

TRANSCRIPT:
${compactTranscript(call.transcript)}`;
    const raw = await executeDynamicPrompt(client, model, provider, prompt);
    return safeJsonParse(raw);
  } catch (err) {
    console.error("[CallWebhook] AI step failed, continuing with rules only:", err.message);
    return null;
  }
};

// ---------- duplicate protection + audit ----------
const claim = async (data) => {
  try {
    return await prisma.outreachCallWebhookLog.create({ data: { ...data, status: "processing" } });
  } catch (err) {
    if (err.code === "P2002") return null; // this call/channel was already handled
    throw err;
  }
};
const finish = (id, status, extra = {}) =>
  prisma.outreachCallWebhookLog.update({ where: { id }, data: { status, ...extra } }).catch(() => { });

// ---------- channels (each one independent: own switch, own template, own log row) ----------
// Linked WhatsApp (Baileys): free-form text built from the template + variables
const sendBaileysChannel = async ({ adminId, customer, template, vars, callId, outcome, aiUsed }) => {
  const log = await claim({ adminId, callId, customerId: customer.id, channel: "whatsapp_baileys", outcome, aiUsed });
  if (!log) return;
  try {
    const waNumber = toWaNumber(customer.ContactNumber, customer.CountryCode);
    if (!waNumber) throw new Error("Invalid customer phone number");
    const images = Array.isArray(template.whatsappImage) ? template.whatsappImage : [];
    await sendBaileysWhatsApp(adminId, waNumber, renderTemplate(template.body, vars), images[0] || null, {
      mediaType: template.whatsappMediaType || "text",
      fileName: template.whatsappFileName || "",
      linkPreview: template.whatsappLinkPreview || null,
      location: template.whatsappLocation || null,
      poll: template.whatsappPoll || null,
      source: "call_webhook",
      customerId: customer.id,
    });
    await finish(log.id, "sent", { provider: "baileys" });
  } catch (err) {
    console.error(`[CallWebhook][${callId}] WhatsApp (Baileys) failed:`, err.message);
    await finish(log.id, "failed", { error: String(err.message).slice(0, 500) });
  }
};

// Official WhatsApp (Meta): only Meta-approved templates; the existing function checks approval and fills its own variables
const sendMetaChannel = async ({ adminId, customer, template, callId, outcome, aiUsed }) => {
  const log = await claim({ adminId, callId, customerId: customer.id, channel: "whatsapp_meta", outcome, aiUsed });
  if (!log) return;
  try {
    const result = await new Promise((resolve) => {
      const req = { admin: { id: adminId }, body: { targetIds: [customer.id], templateId: template.id } };
      const res = { status() { return this; }, json: (d) => resolve(d) };
      sendMetaTemplateMessage(req, res, (err) => resolve({ success: false, error: err?.message || "Meta send failed" }));
    });
    if (!result?.success) throw new Error(result?.errors?.[0]?.error || result?.error || "Meta send failed");
    await finish(log.id, "sent", { provider: "meta" });
  } catch (err) {
    console.error(`[CallWebhook][${callId}] WhatsApp (Meta) failed:`, err.message);
    await finish(log.id, "failed", { error: String(err.message).slice(0, 500) });
  }
};

const sendEmailChannel = async ({ adminId, customer, template, vars, callId, outcome, aiUsed }) => {
  const to = String(customer.Email || "").trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return; // customer has no usable email: nothing to do
  const log = await claim({ adminId, callId, customerId: customer.id, channel: "email", outcome, aiUsed });
  if (!log) return;

  try {
    const subject = renderTemplate(template.subject, vars) || "Thank you for your time";
    const html = looksLikeHtml(template.body)
      ? renderTemplate(template.body, vars, { html: true })
      : escapeHtml(renderTemplate(template.body, vars)).replace(/\n/g, "<br>");
    await sendEmail(to, subject, html, { adminId, source: "call_webhook", customerId: customer.id });
    await finish(log.id, "sent", { provider: "smtp" });
  } catch (err) {
    console.error(`[CallWebhook][${callId}] Email failed:`, err.message);
    await finish(log.id, "failed", { error: String(err.message).slice(0, 500) });
  }
};


const TEMPERATURE_BY_OUTCOME = { INTERESTED: "hot", CALLBACK: "warm", CONVERSATION: "warm", NOT_INTERESTED: "cold" };

const updateLeadTemperature = async (customer, outcome, ai) => {
  const fallback = TEMPERATURE_BY_OUTCOME[outcome];
  if (!fallback) return; // NO_ANSWER / NO_CONVERSATION
  if (ai && ai.leadTemperature === null) return; // AI found no real person
  const fromAi = String(ai?.leadTemperature || "").toLowerCase();
  const temperature = ["hot", "warm", "cold"].includes(fromAi) ? fromAi : fallback;
  // without AI, never downgrade a hot lead just because they talked again
  if (!ai && String(customer.LeadTemperature).toLowerCase() === "hot") return;

  await prisma.customer
    .update({ where: { id: customer.id }, data: { LeadTemperature: temperature, updatedAt: new Date() } })
    .catch((e) => console.error("[CallWebhook] temperature update failed:", e.message));
};

// ---------- main entry: called by the webhook controller AFTER it has answered 200 ----------
export const processOutreachCallWebhook = async (call) => {
  if (call.event && call.event !== "call.completed") return;
  const callId = String(call.callId || call.id || "");
  const adminId = String(call.initiatedByAdminId || "");
  if (!callId || !adminId) return;

  const setting = await prisma.outreachCallWebhookSetting.findUnique({ where: { adminId }, include: { rules: true } });
  if (!setting?.isEnabled) return;

  const customer = await findCustomer(call);
  if (!customer) return console.log(`[CallWebhook][${callId}] customer not found, skipped`);

  const ruleFor = (o) => setting.rules.find((r) => r.outcome === o);
  const hasTemplate = (r) => r && (r.whatsappBaileysTemplateId || r.whatsappMetaTemplateId || r.emailTemplateId);

  let outcome = basicOutcome(call, setting);
  let ai = null;

  // AI only for real conversations, only if enabled, and only if some rule could actually use the result
  /*   if (outcome === "CONVERSATION" && setting.useAi && CONVERSATION_FAMILY.some((o) => hasTemplate(ruleFor(o)))) {
      ai = await aiAnalyse(call);
      if (ai && AI_OUTCOMES.includes(ai.outcome)) outcome = ai.outcome;
    } */

  if (outcome === "CONVERSATION" && setting.useAi) {
    ai = await aiAnalyse(call);
    if (ai && AI_OUTCOMES.includes(ai.outcome)) outcome = ai.outcome;
  }
  await updateLeadTemperature(customer, outcome, ai);

  // INTERESTED / CALLBACK fall back to the generic CONVERSATION rule. NOT_INTERESTED never does (no chasing).
  let rule = ruleFor(outcome);
  if (!rule && ["INTERESTED", "CALLBACK"].includes(outcome)) rule = ruleFor("CONVERSATION");
  if (!hasTemplate(rule)) return console.log(`[CallWebhook][${callId}] outcome ${outcome}: no template configured, nothing sent`);

  const admin = await prisma.admin.findUnique({ where: { id: adminId }, select: { name: true, phone: true, company: true } });
  const vars = {
    customerName: customer.customerName || call.recipientName || "",
    name: customer.customerName || call.recipientName || "",
    phone: customer.ContactNumber || "",
    agentName: call.agent?.name || "",
    adminName: admin?.name || "",
    adminPhone: admin?.phone || "",
    companyName: admin?.company || "",
    visitDay: ai?.visitDay || "",
    visitTime: ai?.visitTime || "",
    requirement: ai?.requirement || "",
    summary: ai?.summary || "",
  };

  const loadTemplate = async (id) => {
    const t = id ? await prisma.template.findUnique({ where: { id } }) : null;
    return t && t.status === "Active" ? t : null;
  };

  const jobs = [];
  if (setting.whatsappBaileysEnabled && rule.whatsappBaileysTemplateId) {
    const t = await loadTemplate(rule.whatsappBaileysTemplateId);
    if (t) jobs.push(sendBaileysChannel({ adminId, customer, template: t, vars, callId, outcome, aiUsed: !!ai }));
  }
  if (setting.whatsappMetaEnabled && rule.whatsappMetaTemplateId) {
    const t = await loadTemplate(rule.whatsappMetaTemplateId);
    if (t) jobs.push(sendMetaChannel({ adminId, customer, template: t, callId, outcome, aiUsed: !!ai }));
  }
  if (setting.emailEnabled && rule.emailTemplateId) {
    const t = await loadTemplate(rule.emailTemplateId);
    if (t) jobs.push(sendEmailChannel({ adminId, customer, template: t, vars, callId, outcome, aiUsed: !!ai }));
  }
  // all channels in parallel: the Baileys throttle can take minutes and must not delay Meta or email
  await Promise.allSettled(jobs);
};