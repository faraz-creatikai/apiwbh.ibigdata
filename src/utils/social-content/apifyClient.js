import { ApifyClient } from "apify-client";
import prisma from "../../config/prismaClient.js";
import ApiError from "../ApiError.js";
import { decryptKey } from "../cryptoHelper.js";

/**
 * Returns an ApifyClient built from the admin's saved config.
 * Picks the default active config, else the most recently updated active one.
 */
export async function getApifyClientForAdmin(adminId, configId = null) {
    if (!adminId) throw new ApiError(401, "Unauthorized");

    const config = await prisma.apifyConfig.findFirst({
        where: { adminId, isActive: true, ...(configId && { id: configId }) },
        orderBy: [{ isDefault: "desc" }, { updatedAt: "desc" }],
    });

    if (!config) {
        throw new ApiError(
            400,
            "No active Apify configuration found. Please add your Apify API token in settings."
        );
    }

    let token;
    try {
        token = decryptKey(config.apiToken);
    } catch {
        throw new ApiError(500, "Stored Apify token could not be decrypted. Please re-save it.");
    }

    // fire-and-forget, must never break the scrape
    prisma.apifyConfig
        .update({ where: { id: config.id }, data: { lastUsedAt: new Date() } })
        .catch(() => { });

    return {
        client: new ApifyClient({ token }),
        config,
        facebookActorId: config.facebookActorId,
        instagramActorId: config.instagramActorId,
        linkedinActorId: config.linkedinActorId,
    };
}