import express from "express";
import { protectRoute } from "../middlewares/auth.js";
import {
  createApifyConfig,
  getApifyConfigs,
  getApifyConfigById,
  updateApifyConfig,
  setDefaultApifyConfig,
  deleteApifyConfig,
  testApifyConfig,
} from "../controllers/apifyConfigController.js";

const apifyConfigRoutes = express.Router();

apifyConfigRoutes.use(protectRoute);

apifyConfigRoutes.post("/", createApifyConfig);
apifyConfigRoutes.get("/", getApifyConfigs);
apifyConfigRoutes.get("/:id", getApifyConfigById);
apifyConfigRoutes.put("/:id", updateApifyConfig);
apifyConfigRoutes.patch("/:id/default", setDefaultApifyConfig);
apifyConfigRoutes.post("/:id/test", testApifyConfig);
apifyConfigRoutes.delete("/:id", deleteApifyConfig);

export default apifyConfigRoutes;