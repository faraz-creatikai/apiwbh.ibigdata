import ApiError from "./ApiError.js";
import { recordSend } from "./channelTracking.js";

const OUTREACH_BASE_URL =
  process.env.OUTREACH_CALLING_URL || "http://localhost:5001";
const OUTREACH_API_KEY = process.env.OUTREACH_TENANT_KEY;

const outreachFetch = async (path, options = {}) => {
  if (!OUTREACH_BASE_URL || !OUTREACH_API_KEY) {
    throw new ApiError(500, "Outreach Calling service is not configured");
  }

  const res = await fetch(`${OUTREACH_BASE_URL}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      "x-api-key": OUTREACH_API_KEY,
      ...(options.headers || {}),
    },
  });

  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ApiError(
      res.status,
      json.message || `Outreach Calling API error (${res.status})`
    );
  }
  return json;
};

export const outreachCalling = {
  // Voices & Agents
  getVoices: () => outreachFetch("/api/agents/voices"),
  createAgent: (payload) =>
    outreachFetch("/api/agents", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  listAgents: (params = {}) => {
    const qs = new URLSearchParams(
      Object.entries(params).filter(([, v]) => v !== undefined && v !== "")
    ).toString();
    return outreachFetch(`/api/agents${qs ? `?${qs}` : ""}`);
  },
  updateAgent: (id, payload) =>
    outreachFetch(`/api/agents/${id}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  deleteAgent: (id) =>
    outreachFetch(`/api/agents/${id}`, { method: "DELETE" }),

  // Calls & Logs
    startCall: async (payload) => {
    // tracking only; browser tests (WEB_TEST) are not real calls
    const track = (extra) => {
      console.log("[track]", payload?.initiatedByAdminId, payload?.mode, extra.status);
      try {
        if (payload?.mode === "WEB_TEST") return;
        recordSend({
          adminId: payload?.initiatedByAdminId ?? null,
          channel: "ai_calling",
          source: payload?.journeyId ? "journey" : payload?.batchId ? "campaign" : "direct",
          recipient: String(payload?.recipientPhone || ""),
          customerId: payload?.externalCustomerId ?? null,
          runId: payload?.runId ?? null,
          ...extra,
        });
      } catch { /* never break a call because of tracking */ }
    };
    try {
      const result = await outreachFetch("/api/calls/start", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      track({ providerMessageId: result?.data?.id ?? null, status: "sent" });
      return result;
    } catch (err) {
      track({ status: "failed", error: String(err.message).slice(0, 500) });
      throw err;
    }
  },
  listCalls: (params = {}) => {
    const qs = new URLSearchParams(
      Object.entries(params).filter(([, v]) => v !== undefined && v !== "")
    ).toString();
    return outreachFetch(`/api/calls${qs ? `?${qs}` : ""}`);
  },
  getCall: (id) => outreachFetch(`/api/calls/${id}`),
  getCallReport: (params = {}) => {
    const qs = new URLSearchParams(
      Object.entries(params).filter(([, v]) => v !== undefined && v !== "")
    ).toString();
    return outreachFetch(`/api/calls/report${qs ? `?${qs}` : ""}`);
  },

  // Incoming call forwarding
  getIncomingForward: () => outreachFetch("/api/incoming-forward"),
  createIncomingForward: (payload) =>
    outreachFetch("/api/incoming-forward", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updateIncomingForward: (id, payload) =>
    outreachFetch(`/api/incoming-forward/${id}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  deleteIncomingForward: (id) =>
    outreachFetch(`/api/incoming-forward/${id}`, { method: "DELETE" }),
  listIncomingForwardLogs: (params = {}) => {
    const qs = new URLSearchParams(
      Object.entries(params).filter(([, v]) => v !== undefined && v !== "")
    ).toString();
    return outreachFetch(`/api/incoming-forward/logs${qs ? `?${qs}` : ""}`);
  },

  // Own provider keys
  getKeys: () => outreachFetch("/api/keys"),
  saveKeys: (payload) =>
    outreachFetch("/api/keys", { method: "PUT", body: JSON.stringify(payload) }),

  // Usage + provider balances
  getUsage: (params = {}) => {
    const qs = new URLSearchParams(
      Object.entries(params).filter(([, v]) => v !== undefined && v !== "")
    ).toString();
    return outreachFetch(`/api/usage${qs ? `?${qs}` : ""}`);
  },
  saveBalance: (payload) =>
    outreachFetch("/api/usage/balance", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
};