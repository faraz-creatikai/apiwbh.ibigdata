import prisma from "../config/prismaClient.js";
import ApiError from "../utils/ApiError.js";

const CHANNELS = ["email", "whatsapp_baileys", "whatsapp_meta", "ai_calling"];
const LABELS = {
  email: "Email",
  whatsapp_baileys: "WhatsApp (Unofficial)",
  whatsapp_meta: "WhatsApp (Official)",
  ai_calling: "AI Calling",
};
const MAX_IDS = 500;

// every form a recipient can be stored in (email as typed, phone with/without country code / "+")
const recipientKeys = (c) => {
  const keys = [];
  const email = String(c.Email || "").trim().toLowerCase();
  if (email) keys.push(email);
  const digits = String(c.ContactNumber || "").replace(/\D/g, "");
  if (digits.length >= 7) {
    const cc = String(c.CountryCode || "91").replace(/\D/g, "");
    const full = digits.length > 10 && digits.startsWith(cc) ? digits : cc + digits;
    keys.push(digits, full, `+${full}`);
  }
  return keys;
};

// POST /channel-tracking/leads   body: { customerIds?: string[], withSummary?: boolean }
// -> { leads: { [customerId]: { email?: {sent,failed,lastAt}, whatsapp_baileys?, whatsapp_meta?, ai_calling? } },
//      summary?: [{ channel, label, sent, failed, leadsReached, last7d, lastAt, withoutLead }] }
// Customers with no activity are simply absent from `leads`.
export const getLeadChannelStats = async (req, res, next) => {
  try {
    const adminId = req.admin.id; // per-admin on purpose (each admin has their own WhatsApp number / mailbox)
    const ids = [...new Set((Array.isArray(req.body?.customerIds) ? req.body.customerIds : []).map(String))].slice(0, MAX_IDS);
    const out = { success: true, leads: {} };

    if (ids.length) {
      const idSet = new Set(ids);
      const customers = await prisma.customer.findMany({
        where: { id: { in: ids } },
        select: { id: true, ContactNumber: true, CountryCode: true, Email: true },
      });
      const byRecipient = new Map();
      for (const c of customers) for (const k of recipientKeys(c)) if (!byRecipient.has(k)) byRecipient.set(k, c.id);

      const rows = await prisma.channelMessage.findMany({
        where: {
          adminId,
          channel: { in: CHANNELS },
          OR: [
            { customerId: { in: ids } },
            ...(byRecipient.size ? [{ recipient: { in: [...byRecipient.keys()] } }] : []),
          ],
        },
        select: { channel: true, status: true, customerId: true, recipient: true, sentAt: true },
      });

      for (const r of rows) {
        const id = r.customerId && idSet.has(r.customerId)
          ? r.customerId
          : byRecipient.get(String(r.recipient).trim().toLowerCase());
        if (!id) continue;
        const lead = (out.leads[id] ??= {});
        const s = (lead[r.channel] ??= { sent: 0, failed: 0, lastAt: null });
        if (r.status === "sent") s.sent++;
        else s.failed++;
        if (r.status === "sent" && (!s.lastAt || r.sentAt > s.lastAt)) s.lastAt = r.sentAt;
      }
    }

    if (req.body?.withSummary) {
      const base = { adminId, channel: { in: CHANNELS } };
      const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      const [byStatus, pairs, recent, orphan] = await Promise.all([
        prisma.channelMessage.groupBy({ by: ["channel", "status"], where: base, _count: { _all: true }, _max: { sentAt: true } }),
        prisma.channelMessage.groupBy({ by: ["channel", "customerId"], where: { ...base, status: "sent", customerId: { not: null } } }),
        prisma.channelMessage.groupBy({ by: ["channel"], where: { ...base, status: "sent", sentAt: { gte: since } }, _count: { _all: true } }),
        prisma.channelMessage.groupBy({ by: ["channel"], where: { ...base, status: "sent", customerId: null }, _count: { _all: true } }),
      ]);
      out.summary = CHANNELS.map((channel) => {
        const sentRow = byStatus.find((x) => x.channel === channel && x.status === "sent");
        const failedRow = byStatus.find((x) => x.channel === channel && x.status === "failed");
        return {
          channel,
          label: LABELS[channel],
          sent: sentRow?._count._all ?? 0,
          failed: failedRow?._count._all ?? 0,
          leadsReached: pairs.filter((p) => p.channel === channel).length,
          last7d: recent.find((x) => x.channel === channel)?._count._all ?? 0,
          lastAt: sentRow?._max.sentAt ?? null,
          withoutLead: orphan.find((x) => x.channel === channel)?._count._all ?? 0, // sends not linked to a customer id
        };
      });
    }

    res.json(out);
  } catch (err) {
    next(err instanceof ApiError ? err : new ApiError(500, "Failed to load channel tracking"));
  }
};