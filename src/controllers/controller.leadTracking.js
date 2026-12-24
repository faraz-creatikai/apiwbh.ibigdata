import prisma from "../config/prismaClient.js";
import ApiError from "../utils/ApiError.js";
// ⚠️ adjust this path to wherever getCustomerAccessFilter is exported from
import { getCustomerAccessFilter } from "./controller.customer.js";

const CHANNELS = ["email", "whatsapp_baileys", "whatsapp_meta", "ai_calling"];
const LABELS = {
  email: "Email",
  whatsapp_baileys: "WhatsApp (Unofficial)",
  whatsapp_meta: "WhatsApp (Official)",
  ai_calling: "AI Calling",
};
const MAX_IDS = 500;
const MAX_LIMIT = 100;
const MAX_FILTER_IDS = 50000; // safety cap for the "id in (...)" channel filter

// ▼▼▼ CHANGED (new): which tracking rows an admin may see ▼▼▼
// Email / WhatsApp: own sends only.
// AI calling: own calls, plus anyone's calls to customers this admin can access.
const visibleTo = async (admin) => {
  const adminId = admin.id || admin._id;
  const calls = { channel: "ai_calling" };
  const access = await getCustomerAccessFilter(admin);
  if (Object.keys(access).length) {
    const called = await prisma.channelMessage.groupBy({
      by: ["customerId"],
      where: { channel: "ai_calling", customerId: { not: null } },
    });
    const allowed = await prisma.customer.findMany({
      where: { AND: [access, { id: { in: called.map((c) => c.customerId) } }] },
      select: { id: true },
    });
    calls.customerId = { in: allowed.map((c) => c.id) };
  }
  return { OR: [calls, { adminId }] };
};
// ▲▲▲ CHANGED ▲▲▲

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

/**
 * Per-customer channel counts for a list of customers (only rows this admin may see).
 * customers: [{ id, ContactNumber, CountryCode, Email }]
 * returns { [customerId]: { [channel]: { sent, failed, lastAt } } }
 */
const collectLeadStats = async (visible, customers) => { // CHANGED: was (adminId, customers)
  const leads = {};
  if (!customers.length) return leads;

  const ids = customers.map((c) => c.id);
  const idSet = new Set(ids);
  const byRecipient = new Map();
  for (const c of customers) for (const k of recipientKeys(c)) if (!byRecipient.has(k)) byRecipient.set(k, c.id);

  const rows = await prisma.channelMessage.findMany({
    where: {
      channel: { in: CHANNELS },
      // ▼▼▼ CHANGED: was "adminId" plus this OR ▼▼▼
      AND: [
        visible,
        {
          OR: [
            { customerId: { in: ids } },
            ...(byRecipient.size ? [{ recipient: { in: [...byRecipient.keys()] } }] : []),
          ],
        },
      ],
      // ▲▲▲ CHANGED ▲▲▲
    },
    select: { channel: true, status: true, customerId: true, recipient: true, sentAt: true },
  });

  for (const r of rows) {
    const id =
      r.customerId && idSet.has(r.customerId)
        ? r.customerId
        : byRecipient.get(String(r.recipient).trim().toLowerCase());
    if (!id) continue;
    const lead = (leads[id] ??= {});
    const s = (lead[r.channel] ??= { sent: 0, failed: 0, lastAt: null });
    if (r.status === "sent") s.sent++;
    else s.failed++;
    if (r.status === "sent" && (!s.lastAt || r.sentAt > s.lastAt)) s.lastAt = r.sentAt;
  }
  return leads;
};

// POST /channel-tracking/leads   body: { customerIds?: string[], withSummary?: boolean }
export const getLeadChannelStats = async (req, res, next) => {
  try {
    const visible = await visibleTo(req.admin); // CHANGED: was const adminId = req.admin.id (and the debug log is removed)
    const ids = [...new Set((Array.isArray(req.body?.customerIds) ? req.body.customerIds : []).map(String))].slice(0, MAX_IDS);
    const out = { success: true, leads: {} };

    if (ids.length) {
      const customers = await prisma.customer.findMany({
        where: { id: { in: ids } },
        select: { id: true, ContactNumber: true, CountryCode: true, Email: true },
      });
      out.leads = await collectLeadStats(visible, customers); // CHANGED
    }

    if (req.body?.withSummary) {
      const base = { ...visible, channel: { in: CHANNELS } }; // CHANGED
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
          withoutLead: orphan.find((x) => x.channel === channel)?._count._all ?? 0,
        };
      });
    }

    res.json(out);
  } catch (err) {
    next(err instanceof ApiError ? err : new ApiError(500, "Failed to load channel tracking"));
  }
};

/* ───────────────────────── paginated customer logs ───────────────────────── */

const TEXT_FILTERS = ["Campaign", "CustomerType", "CustomerSubType", "City", "Location", "SubLocation"];

/**
 * POST /channel-tracking/logs
 * body: {
 *   page?, limit?, keyword?,
 *   filters?: { Campaign, CustomerType, CustomerSubType, City, Location, SubLocation },
 *   channels?: ChannelKey[],          // channels the filter applies to
 *   mode?: "contacted" | "not_contacted",
 *   match?: "any" | "all",            // contacted mode only
 *   minSent?: number                  // contacted mode only: sent count >= minSent per channel
 * }
 * -> { success, data: Row[], pagination: { page, limit, total, totalPages } }
 * Customer visibility = same rules as getCustomer (role access, not closed, not archived by me).
 */
export const getChannelLogs = async (req, res, next) => {
  try {
    const admin = req.admin;
    const adminId = admin.id || admin._id;
    const visible = await visibleTo(admin); // CHANGED (new line)
    const b = req.body || {};

    const page = Math.max(1, parseInt(b.page, 10) || 1);
    const limit = Math.min(MAX_LIMIT, Math.max(1, parseInt(b.limit, 10) || 25));
    const filters = b.filters && typeof b.filters === "object" ? b.filters : {};
    const channels = [...new Set(Array.isArray(b.channels) ? b.channels : [])].filter((c) => CHANNELS.includes(c));
    const mode = ["contacted", "not_contacted", "failed"].includes(b.mode) ? b.mode : "all";
    const match = mode === "contacted" && b.match === "all" ? "all" : "any";
    const minSent = mode === "contacted" ? Math.min(1000, Math.max(1, parseInt(b.minSent, 10) || 1)) : 1;

    const AND = [];

    // 1. role-based visibility (same as getCustomer)
    const accessFilter = await getCustomerAccessFilter(admin);
    if (Object.keys(accessFilter).length > 0) AND.push(accessFilter);
    AND.push({ DealClosed: false });
    AND.push({ archivedBy: { none: { adminId } } });

    // 2. master filters
    for (const k of TEXT_FILTERS) {
      const v = String(filters[k] ?? "").trim();
      if (v) AND.push({ [k]: { contains: v } });
    }

    // 3. keyword: every token must match name / email / number
    const tokens = String(b.keyword ?? "").trim().split(/\s+/).filter(Boolean).slice(0, 6);
    for (const t of tokens) {
      AND.push({
        OR: [{ customerName: { contains: t } }, { Email: { contains: t } }, { ContactNumber: { contains: t } }],
      });
    }

    // 4. channel filter (mode "contacted" / "not_contacted").
    //    A lead counts as contacted when a send went to its email/phone (any customerId), or was saved with its customerId.
    if (mode !== "all" && channels.length) {
      const msgBase = { ...visible, status: mode === "failed" ? "failed" : "sent", channel: { in: channels } }; // CHANGED
      const [byCustomer, byRecipient] = await Promise.all([
        prisma.channelMessage.groupBy({ by: ["customerId", "channel"], where: { ...msgBase, customerId: { not: null } }, _count: { _all: true } }),
        prisma.channelMessage.groupBy({ by: ["recipient", "channel"], where: msgBase, _count: { _all: true } }),
      ]);

      const bump = (map, id, ch, n) => {
        const m = map.get(id) ?? map.set(id, {}).get(id);
        m[ch] = (m[ch] || 0) + n;
      };
      const custCounts = new Map(); // customerId -> { channel: n }
      for (const g of byCustomer) bump(custCounts, g.customerId, g.channel, g._count._all);

      const recCounts = new Map(); // customerId -> { channel: n } via recipient match
      const rec = new Map();
      const emails = new Set();
      const phones = new Set();
      for (const g of byRecipient) {
        const raw = String(g.recipient).trim().toLowerCase();
        if (!raw) continue;
        (rec.get(raw) ?? rec.set(raw, []).get(raw)).push({ channel: g.channel, n: g._count._all });
        if (raw.includes("@")) emails.add(raw);
        else {
          const d = raw.replace(/\D/g, "");
          if (d.length >= 7) { phones.add(d); if (d.length > 10) phones.add(d.slice(-10)); }
        }
      }
      const or = [];
      if (emails.size) or.push({ Email: { in: [...emails] } });
      if (phones.size) or.push({ ContactNumber: { in: [...phones] } });
      if (or.length) {
        const cands = await prisma.customer.findMany({
          where: { OR: or },
          select: { id: true, Email: true, ContactNumber: true, CountryCode: true },
        });
        for (const c of cands) {
          for (const k of new Set(recipientKeys(c))) for (const r of rec.get(k) ?? []) bump(recCounts, c.id, r.channel, r.n);
        }
      }

      // per channel take the larger of the two counts (same message can be in both, so never add them)
      const hit = [];
      for (const id of new Set([...custCounts.keys(), ...recCounts.keys()])) {
        const ok = channels.filter((ch) => Math.max(custCounts.get(id)?.[ch] || 0, recCounts.get(id)?.[ch] || 0) >= minSent);
        if (match === "all" ? ok.length === channels.length : ok.length > 0) hit.push(id);
      }
      if (hit.length > MAX_FILTER_IDS) throw new ApiError(400, "Channel filter matches too many leads, narrow it with other filters");
      AND.push(mode === "not_contacted" ? { id: { notIn: hit } } : { id: { in: hit } });
    }

    const where = { AND };
    const [total, customers] = await Promise.all([
      prisma.customer.count({ where }),
      prisma.customer.findMany({
        where,
        orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }, { id: "asc" }], // id = stable tiebreak for paging
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true, customerName: true, Email: true, ContactNumber: true, CountryCode: true,
          Campaign: true, CustomerType: true, CustomerSubType: true,
          City: true, Location: true, SubLocation: true, CreatedById: true,
        },
      }),
    ]);

    const leads = await collectLeadStats(visible, customers); // CHANGED

    const data = customers.map((c) => {
      const channelsMap = leads[c.id] || {};
      let totalSent = 0, totalFailed = 0, lastAt = null;
      for (const s of Object.values(channelsMap)) {
        totalSent += s.sent;
        totalFailed += s.failed;
        if (s.lastAt && (!lastAt || s.lastAt > lastAt)) lastAt = s.lastAt;
      }
      // same masking rule as getCustomer
      const hidden = admin.role === "agent" && c.CreatedById !== adminId;
      return {
        id: c.id,
        customerName: c.customerName,
        Email: c.Email || "",
        ContactNumber: hidden ? "Forbidden" : c.ContactNumber,
        CountryCode: c.CountryCode || "91",
        contactHidden: hidden,
        Campaign: c.Campaign || "",
        CustomerType: c.CustomerType || "",
        CustomerSubType: c.CustomerSubType || "",
        City: c.City || "",
        Location: c.Location || "",
        SubLocation: c.SubLocation || "",
        channels: channelsMap,
        totalSent,
        totalFailed,
        lastAt,
      };
    });

    res.json({
      success: true,
      data,
      pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    });
  } catch (err) {
    next(err instanceof ApiError ? err : new ApiError(500, "Failed to load channel logs"));
  }
};