import { MiningDataAgent } from "../../ai/agent.js";


export const EMPTY_INSIGHTS = {
  summary: "",
  trends: [],
  demandSignals: [],
  sentiment: { positive: 0, neutral: 0, negative: 0 },
  opportunities: [],
};

// Guarantees every key exists, whatever the model returned
export const normalizeInsights = (raw) => ({
  summary: typeof raw?.summary === "string" ? raw.summary : "",
  trends: Array.isArray(raw?.trends) ? raw.trends : [],
  demandSignals: Array.isArray(raw?.demandSignals) ? raw.demandSignals : [],
  sentiment: {
    positive: Number(raw?.sentiment?.positive) || 0,
    neutral: Number(raw?.sentiment?.neutral) || 0,
    negative: Number(raw?.sentiment?.negative) || 0,
  },
  opportunities: Array.isArray(raw?.opportunities) ? raw.opportunities : [],
});

// Prisma BigInt/Date safe
export const serializePosts = (posts) =>
  JSON.parse(
    JSON.stringify(posts, (_, v) => (typeof v === "bigint" ? Number(v) : v))
  );

const withTimeout = (promise, ms) =>
  Promise.race([
    promise,
    new Promise((_, rej) =>
      setTimeout(() => rej(new Error("AI_TIMEOUT")), ms)
    ),
  ]);

// Turn provider errors into a short, safe message for the UI
const toWarning = (err) => {
  const msg = String(err?.message || "");
  if (msg.includes("model_not_found") || msg.includes("404"))
    return "AI model is currently unavailable. Showing posts without AI insights.";
  if (msg.includes("429") || /rate.?limit/i.test(msg))
    return "AI rate limit reached. Showing posts without AI insights.";
  if (msg === "AI_TIMEOUT")
    return "AI analysis timed out. Showing posts without AI insights.";
  return "AI analysis failed. Showing posts without AI insights.";
};

/** Never throws. Always returns { insights, warning }. */
export async function getInsightsSafely({ query, posts }) {
  if (!posts?.length) return { insights: EMPTY_INSIGHTS, warning: null };
  try {
    const ai = await withTimeout(MiningDataAgent({ query, posts }), 25000);
    return { insights: normalizeInsights(ai), warning: null };
  } catch (err) {
  console.error("[MiningDataAgent] failed:", err?.message);

  // pull the readable part out of: 404 {"error":{"message":"..."}}
  let reason = String(err?.message || "");
  try {
    reason = JSON.parse(reason.slice(reason.indexOf("{")))?.error?.message || reason;
  } catch {}

  return {
    insights: { ...EMPTY_INSIGHTS, summary: "AI insights are unavailable right now." },
    warning: `${toWarning(err)} Reason: ${reason.slice(0, 200)}`,
  };
}
}