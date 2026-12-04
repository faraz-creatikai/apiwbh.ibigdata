import { ApifyClient } from "apify-client";
import prisma from "../config/prismaClient.js";
import ApiError from "../utils/ApiError.js";
import { encryptKey, decryptKey } from "../utils/cryptoHelper.js";

// never expose the encrypted token
const toPublic = ({ apiToken, ...rest }) => rest;

const findOwned = (id, adminId) =>
    prisma.apifyConfig.findFirst({ where: { id, adminId } });

/* ───────── CREATE ───────── */
export const createApifyConfig = async (req, res, next) => {
    try {
        const adminId = req.admin?.id;
        const { name, apiToken, facebookActorId, instagramActorId, linkedinActorId, isDefault } = req.body;

        if (!name?.trim() || !apiToken?.trim()) {
            return res.status(400).json({ success: false, message: "name and apiToken are required" });
        }

        const token = apiToken.trim();
        const existingCount = await prisma.apifyConfig.count({ where: { adminId } });
        const makeDefault = isDefault === true || existingCount === 0; // first config is default

        const config = await prisma.$transaction(async (tx) => {
            if (makeDefault) {
                await tx.apifyConfig.updateMany({
                    where: { adminId, isDefault: true },
                    data: { isDefault: false },
                });
            }
            return tx.apifyConfig.create({
                data: {
                    adminId,
                    name: name.trim(),
                    apiToken: encryptKey(token),
                    tokenLast4: token.slice(-4),
                    ...(facebookActorId?.trim() && { facebookActorId: facebookActorId.trim() }),
                    ...(instagramActorId?.trim() && { instagramActorId: instagramActorId.trim() }),
                    ...(linkedinActorId?.trim() && { linkedinActorId: linkedinActorId.trim() }),
                    isDefault: makeDefault,
                },
            });
        });

        res.status(201).json({ success: true, data: toPublic(config) });
    } catch (error) {
        next(new ApiError(500, error.message));
    }
};

/* ───────── READ (list) ───────── */
export const getApifyConfigs = async (req, res, next) => {
    try {
        const configs = await prisma.apifyConfig.findMany({
            where: { adminId: req.admin?.id },
            orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }],
        });
        res.json({ success: true, data: configs.map(toPublic) });
    } catch (error) {
        next(new ApiError(500, error.message));
    }
};

/* ───────── READ (one) ───────── */
export const getApifyConfigById = async (req, res, next) => {
    try {
        const config = await findOwned(req.params.id, req.admin?.id);
        if (!config) return next(new ApiError(404, "Apify config not found"));
        res.json({ success: true, data: toPublic(config) });
    } catch (error) {
        next(new ApiError(500, error.message));
    }
};

/* ───────── UPDATE ───────── */
export const updateApifyConfig = async (req, res, next) => {
    try {
        const adminId = req.admin?.id;
        const { id } = req.params;
        const { name, apiToken, facebookActorId, instagramActorId,linkedinActorId, isActive, isDefault } = req.body;

        const existing = await findOwned(id, adminId);
        if (!existing) return next(new ApiError(404, "Apify config not found"));

        const data = {};
        if (name?.trim()) data.name = name.trim();
        if (facebookActorId?.trim()) data.facebookActorId = facebookActorId.trim();
        if (instagramActorId?.trim()) data.instagramActorId = instagramActorId.trim();
        if (linkedinActorId?.trim()) data.linkedinActorId = linkedinActorId.trim();
        if (typeof isActive === "boolean") data.isActive = isActive;

        // token only changes when a new one is sent
        if (apiToken?.trim()) {
            data.apiToken = encryptKey(apiToken.trim());
            data.tokenLast4 = apiToken.trim().slice(-4);
        }

        const updated = await prisma.$transaction(async (tx) => {
            if (isDefault === true) {
                await tx.apifyConfig.updateMany({
                    where: { adminId, isDefault: true, NOT: { id } },
                    data: { isDefault: false },
                });
                data.isDefault = true;
            }
            return tx.apifyConfig.update({ where: { id }, data });
        });

        res.json({ success: true, data: toPublic(updated) });
    } catch (error) {
        next(new ApiError(500, error.message));
    }
};

/* ───────── SET DEFAULT ───────── */
export const setDefaultApifyConfig = async (req, res, next) => {
    try {
        const adminId = req.admin?.id;
        const { id } = req.params;

        const existing = await findOwned(id, adminId);
        if (!existing) return next(new ApiError(404, "Apify config not found"));

        const updated = await prisma.$transaction(async (tx) => {
            await tx.apifyConfig.updateMany({
                where: { adminId, isDefault: true },
                data: { isDefault: false },
            });
            return tx.apifyConfig.update({ where: { id }, data: { isDefault: true } });
        });

        res.json({ success: true, data: toPublic(updated) });
    } catch (error) {
        next(new ApiError(500, error.message));
    }
};

/* ───────── DELETE ───────── */
export const deleteApifyConfig = async (req, res, next) => {
    try {
        const adminId = req.admin?.id;
        const { id } = req.params;

        const existing = await findOwned(id, adminId);
        if (!existing) return next(new ApiError(404, "Apify config not found"));

        await prisma.$transaction(async (tx) => {
            await tx.apifyConfig.delete({ where: { id } });

            // if the default was deleted, promote the newest remaining one
            if (existing.isDefault) {
                const next = await tx.apifyConfig.findFirst({
                    where: { adminId },
                    orderBy: { updatedAt: "desc" },
                });
                if (next) await tx.apifyConfig.update({ where: { id: next.id }, data: { isDefault: true } });
            }
        });

        res.json({ success: true, message: "Apify config deleted" });
    } catch (error) {
        next(new ApiError(500, error.message));
    }
};

/* ───────── TEST TOKEN ───────── */
export const testApifyConfig = async (req, res, next) => {
    try {
        const existing = await findOwned(req.params.id, req.admin?.id);
        if (!existing) return next(new ApiError(404, "Apify config not found"));

        let token;
        try {
            token = decryptKey(existing.apiToken);
        } catch {
            return res.status(500).json({
                success: false,
                message: "Stored token could not be decrypted. Please re-save it.",
            });
        }

        try {
            const user = await new ApifyClient({ token }).user().get();
            return res.json({
                success: true,
                message: "Token is valid",
                data: { username: user?.username ?? null },
            });
        } catch {
            return res.status(400).json({ success: false, message: "Apify rejected this token" });
        }
    } catch (error) {
        next(new ApiError(500, error.message));
    }
};