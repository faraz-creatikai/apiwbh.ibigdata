import ApiError from "./ApiError.js";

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
  startCall: (payload) =>
    outreachFetch("/api/calls/start", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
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
};