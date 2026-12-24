import express from "express";
import { protectRoute } from "../middlewares/auth.js";
import {
  getCallingVoices,
  createCallingAgent,
  listCallingAgents,
  updateCallingAgent,
  deleteCallingAgent,
  startOutreachCall,
  listOutreachCalls,
  getOutreachCallDetails,
  handleOutreachWebhook,
  getWebhookSettings,
  saveWebhookSettings,
  listWebhookLogs,
  getIncomingForward,
  listIncomingForwardLogs,
  createIncomingForward,
  updateIncomingForward,
  deleteIncomingForward,
  getOutreachCallReport,
  getOutreachUsage,
  saveOutreachBalance,
  getOutreachKeys,
  saveOutreachKeys,
} from "../controllers/controller.outreachCalling.js";
import { getCallingRun, getCallingRuns } from "../controllers/controller.outreachCallingStats.js";


const outreachCallingRoutes = express.Router();

// Public webhook endpoint (verified via x-api-key header)
outreachCallingRoutes.post("/webhook", handleOutreachWebhook);

// Protected CRM routes
outreachCallingRoutes.use(protectRoute);

// Voices & Agents
outreachCallingRoutes.get("/voices", getCallingVoices);
outreachCallingRoutes.post("/agents", createCallingAgent);
outreachCallingRoutes.get("/agents", listCallingAgents);
outreachCallingRoutes.patch("/agents/:id", updateCallingAgent);
outreachCallingRoutes.delete("/agents/:id", deleteCallingAgent);

// Calls & Logs
outreachCallingRoutes.post("/calls/start", startOutreachCall);
outreachCallingRoutes.get("/calls", listOutreachCalls);
outreachCallingRoutes.get("/calls/report", getOutreachCallReport);
outreachCallingRoutes.get("/calls/:id", getOutreachCallDetails);



// Call webhook settings (per admin) + what was sent  (NEW)
outreachCallingRoutes.get("/webhook-settings", getWebhookSettings);
outreachCallingRoutes.put("/webhook-settings", saveWebhookSettings);
outreachCallingRoutes.get("/webhook-logs", listWebhookLogs);


// Calling campaign results (read only)
outreachCallingRoutes.get("/campaign-stats/:campaignId", getCallingRuns);
outreachCallingRoutes.get("/campaign-stats/:campaignId/runs/:runId", getCallingRun);

// Incoming call forwarding
outreachCallingRoutes.get("/incoming-forward", getIncomingForward);
outreachCallingRoutes.get("/incoming-forward/logs", listIncomingForwardLogs);
outreachCallingRoutes.post("/incoming-forward", createIncomingForward);
outreachCallingRoutes.patch("/incoming-forward/:id", updateIncomingForward);
outreachCallingRoutes.delete("/incoming-forward/:id", deleteIncomingForward);

// Usage + provider balances
outreachCallingRoutes.get("/usage", getOutreachUsage);
outreachCallingRoutes.post("/usage/balance", saveOutreachBalance);

outreachCallingRoutes.get("/keys", getOutreachKeys);
outreachCallingRoutes.put("/keys", saveOutreachKeys);

export default outreachCallingRoutes;