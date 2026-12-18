import prisma from "../config/prismaClient.js";
import ApiError from "../utils/ApiError.js";
import { recordSend } from "../utils/channelTracking.js";
import { toWaNumber } from "../utils/phone.js";
import { uploadMetaSampleToMediaId } from "./controller.whatsappMeta.js";

const GRAPH = "https://graph.facebook.com/v21.0";

const toMetaName = (name) => name.toLowerCase().replace(/[^a-z0-9_]/g, "_");

// CRM stores media as a JSON array (or a JSON string of one)
const firstMediaUrl = (field) => {
    try {
        const parsed = typeof field === "string" ? JSON.parse(field) : field;
        return Array.isArray(parsed) && typeof parsed[0] === "string" && parsed[0] ? parsed[0] : null;
    } catch {
        return typeof field === "string" && field.startsWith("http") ? field : null;
    }
};


// ==========================================
// 1. CREATE DRAFT CAMPAIGN
// ==========================================
// Two ways to pick a template:
//   - templateId   -> a CRM template (existing behaviour, unchanged)
//   - templateName -> a template that is approved in Meta but has no CRM record
//                     (needs the two nullable columns added to WhatsAppCampaign)
export const createCampaign = async (req, res, next) => {
    try {
        const adminId = req.admin.id;
        const { name, templateId, templateName, headerMediaUrl, targetIds, scheduledAt } = req.body;

        if (!name) return next(new ApiError(400, "Campaign name is required."));
        if (!templateId && !templateName) return next(new ApiError(400, "Select a template."));

        const isMetaOnly = !templateId && !!templateName;

        const campaign = await prisma.whatsAppCampaign.create({
            data: {
                adminId,
                name,
                // templateId stays required (the Baileys flow relies on it), so Meta-only
                // templates store a marker here instead of a CRM id.
                templateId: isMetaOnly ? `meta:${templateName}` : templateId,
                ...(isMetaOnly ? { metaTemplateName: templateName, headerMediaUrl: headerMediaUrl || null } : {}),
                targetIds: targetIds || [],
                status: "DRAFT",
                scheduledAt: scheduledAt ? new Date(scheduledAt) : null,
            }
        });

        res.status(201).json({ success: true, campaign });
    } catch (err) {
        console.error("❌ Create Campaign Error:", err.message);
        next(new ApiError(500, "Failed to create campaign draft"));
    }
};

// ==========================================
// 2. GET ALL CAMPAIGNS & SESSIONS
// ==========================================
export const getCampaigns = async (req, res, next) => {
    try {
        const adminId = req.admin.id;

        const campaigns = await prisma.whatsAppCampaign.findMany({
            where: { adminId },
            include: { sessions: { orderBy: { startedAt: 'desc' } } },
            orderBy: { createdAt: 'desc' }
        });

        res.status(200).json({ success: true, campaigns });
    } catch (err) {
        next(new ApiError(500, "Failed to fetch campaigns"));
    }
};

// ==========================================
// 5. GET META WHATSAPP OVERVIEW STATS
// ==========================================
export const getMetaOverviewStats = async (req, res, next) => {
    try {
        const adminId = req.admin.id;
        const now = new Date();
        const startOfThisMonth = new Date(now.getFullYear(), now.getMonth(), 1);
        const startOfLastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);

        // Last 7 days window for daily activity chart
        const sevenDaysAgo = new Date(now);
        sevenDaysAgo.setHours(0, 0, 0, 0);
        sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 6);

        const [allMetaMessages, recentCampaignsRaw] = await Promise.all([
            prisma.whatsAppMessage.findMany({
                where: { adminId, source: "meta" },
                select: {
                    fromMe: true,
                    status: true,
                    phoneKey: true,
                    timestamp: true,
                },
            }),
            prisma.whatsAppCampaign.findMany({
                where: { adminId },
                include: {
                    sessions: { orderBy: { startedAt: "desc" } },
                },
                orderBy: { createdAt: "desc" },
                take: 6,
            }),
        ]);

        // --- Aggregate message metrics ---
        let messagesSent = 0;
        let delivered = 0;
        let read = 0;
        let failed = 0;
        let replies = 0;

        let sentThisMonth = 0;
        let sentLastMonth = 0;

        const allContacts = new Set();
        const thisMonthContacts = new Set();
        const lastMonthContacts = new Set();

        // Prepare last 7 days buckets (YYYY-MM-DD)
        const dailyMap = new Map();
        for (let i = 0; i < 7; i++) {
            const d = new Date(sevenDaysAgo);
            d.setDate(sevenDaysAgo.getDate() + i);
            const key = d.toISOString().slice(0, 10);
            const label = d.toLocaleDateString("en-IN", { weekday: "short" });
            dailyMap.set(key, { date: key, label, sent: 0, delivered: 0, replies: 0 });
        }

        for (const msg of allMetaMessages) {
            const ts = new Date(msg.timestamp);
            const dayKey = ts.toISOString().slice(0, 10);
            const bucket = dailyMap.get(dayKey);

            if (msg.phoneKey) {
                allContacts.add(msg.phoneKey);
                if (ts >= startOfThisMonth) thisMonthContacts.add(msg.phoneKey);
                else if (ts >= startOfLastMonth && ts < startOfThisMonth) lastMonthContacts.add(msg.phoneKey);
            }

            if (msg.fromMe) {
                messagesSent++;
                if (ts >= startOfThisMonth) sentThisMonth++;
                else if (ts >= startOfLastMonth && ts < startOfThisMonth) sentLastMonth++;

                if (msg.status === "delivered" || msg.status === "read") delivered++;
                if (msg.status === "read") read++;
                if (msg.status === "failed") failed++;

                if (bucket) {
                    bucket.sent++;
                    if (msg.status === "delivered" || msg.status === "read") bucket.delivered++;
                }
            } else {
                replies++;
                if (bucket) bucket.replies++;
            }
        }

        const pct = (part, total) => (total > 0 ? Math.round((part / total) * 100) : 0);
        const calcTrend = (curr, prev) => {
            if (prev === 0) return curr > 0 ? 100 : 0;
            return Math.round(((curr - prev) / prev) * 100);
        };

        const stats = {
            messagesSent,
            messagesSentTrend: calcTrend(sentThisMonth, sentLastMonth),
            delivered,
            deliveredRate: pct(delivered, messagesSent),
            read,
            readRate: pct(read, messagesSent),
            replies,
            replyRate: pct(replies, messagesSent),
            failed,
            failedRate: pct(failed, messagesSent),
            contacts: allContacts.size,
            contactsTrend: calcTrend(thisMonthContacts.size, lastMonthContacts.size),
        };

        const recentCampaigns = recentCampaignsRaw.map((c) => {
            const s = c.sessions?.[0];
            const sent = s?.sent ?? 0;
            const del = s?.delivered ?? 0;
            const rep = s?.replied ?? 0;
            return {
                id: c.id,
                name: c.name,
                sent,
                delivered: del,
                deliveredRate: pct(del, sent),
                replies: rep,
                replyRate: pct(rep, sent),
                status: c.status,
                date: new Date(s?.startedAt || c.createdAt).toLocaleDateString("en-IN", {
                    day: "2-digit",
                    month: "short",
                    year: "numeric",
                }),
            };
        });

        res.status(200).json({
            success: true,
            stats,
            dailyActivity: Array.from(dailyMap.values()),
            recentCampaigns,
        });
    } catch (err) {
        console.error("❌ Meta Overview Stats Error:", err.message);
        next(new ApiError(500, "Failed to load Meta WhatsApp overview stats"));
    }
};

// ==========================================
// 6. GET SINGLE CAMPAIGN INSIGHTS (DETAILED)
// ==========================================
const defaultStatusMessage = (status) => {
    const s = String(status || "").toLowerCase();
    if (s === "read") return "Message read by recipient";
    if (s === "delivered") return "Delivered to recipient's device";
    if (s === "sent") return "Accepted by Meta, awaiting delivery";
    if (s === "failed") return "Message failed to deliver";
    return "Status pending";
};

export const getCampaignInsights = async (req, res, next) => {
    try {
        const adminId = req.admin.id;
        const { campaignId } = req.params;

        const campaign = await prisma.whatsAppCampaign.findUnique({
            where: { id: campaignId, adminId },
            include: {
                sessions: { orderBy: { startedAt: "desc" } },
            },
        });

        if (!campaign) {
            return next(new ApiError(404, "Campaign not found."));
        }

        const latestSession = campaign.sessions?.[0] || null;

        let messages = [];
        if (latestSession) {
            messages = await prisma.whatsAppMessage.findMany({
                where: {
                    adminId,
                    campaignSessionId: latestSession.id,
                    fromMe: true,
                },
                select: {
                    id: true,
                    phoneKey: true,
                    waId: true,
                    status: true,
                    statusReason: true,
                    timestamp: true,
                },
                orderBy: { timestamp: "desc" },
                take: 200,
            });
        }

        // Map phoneKey -> customerName for readable recipient rows
        const targetIds = Array.isArray(campaign.targetIds) ? campaign.targetIds : [];
        const customerNameByPhoneKey = new Map();

        if (targetIds.length > 0) {
            const customers = await prisma.customer.findMany({
                where: { id: { in: targetIds } },
                select: { customerName: true, ContactNumber: true },
            });
            for (const c of customers) {
                const digits = String(c.ContactNumber || "").replace(/\D/g, "");
                if (digits.length >= 10) {
                    customerNameByPhoneKey.set(digits.slice(-10), c.customerName || "Customer");
                }
            }
        }

        const recipientLogs = messages.map((m) => ({
            id: m.id,
            phoneKey: m.phoneKey,
            customerName: customerNameByPhoneKey.get(m.phoneKey) || "Customer",
            status: m.status,
            statusMessage: m.statusReason || defaultStatusMessage(m.status),
            timestamp: m.timestamp,
        }));

        const pct = (part, total) => (total > 0 ? Math.round((part / total) * 100) : 0);
        const sent = latestSession?.sent ?? 0;
        const delivered = latestSession?.delivered ?? 0;
        const read = latestSession?.read ?? 0;
        const replied = latestSession?.replied ?? 0;
        const failed = latestSession?.failed ?? 0;
        const totalRecipients = latestSession?.totalRecipients ?? targetIds.length;

        const durationSec =
            latestSession?.startedAt && latestSession?.completedAt
                ? Math.max(
                    1,
                    Math.round(
                        (new Date(latestSession.completedAt).getTime() -
                            new Date(latestSession.startedAt).getTime()) /
                        1000
                    )
                )
                : null;

        res.status(200).json({
            success: true,
            campaign: {
                id: campaign.id,
                name: campaign.name,
                status: campaign.status,
                templateId: campaign.templateId,
                metaTemplateName: campaign.metaTemplateName || null,
                createdAt: campaign.createdAt,
                targetCount: targetIds.length,
            },
            session: latestSession
                ? {
                    ...latestSession,
                    deliveryRate: pct(delivered, sent || totalRecipients),
                    readRate: pct(read, delivered || sent || totalRecipients),
                    replyRate: pct(replied, delivered || sent || totalRecipients),
                    failureRate: pct(failed, totalRecipients),
                    durationSec,
                }
                : null,
            recipientLogs,
        });
    } catch (err) {
        console.error("❌ Campaign Insights Error:", err.message);
        next(new ApiError(500, "Failed to load campaign insights"));
    }
};
// ==========================================
// 3. START CAMPAIGN (EXECUTE SESSION)
// ==========================================
const isMetaPreviewUrl = (url) =>
    typeof url === "string" &&
    /https?:\/\/[^/]*(scontent|whatsapp\.net|fbcdn\.net|fbsbx\.com)/i.test(url);

// ==========================================
// 3. START CAMPAIGN (EXECUTE SESSION)
// ==========================================
export const startCampaign = async (req, res, next) => {
    try {
        const adminId = req.admin.id;
        const { campaignId } = req.params;

        const campaign = await prisma.whatsAppCampaign.findUnique({ where: { id: campaignId, adminId } });
        const config = await prisma.whatsAppMetaConfig.findUnique({ where: { adminId } });
        if (!campaign || !config) {
            return next(new ApiError(404, "Invalid campaign or Meta configuration."));
        }

        const isMetaOnly = !!campaign.metaTemplateName;
        const template = isMetaOnly ? null : await prisma.template.findUnique({ where: { id: campaign.templateId } });
        if (!isMetaOnly && !template) {
            return next(new ApiError(404, "Template for this campaign was not found."));
        }

        const targetIds = campaign.targetIds;
        if (!Array.isArray(targetIds) || targetIds.length === 0) {
            return next(new ApiError(400, "No recipients selected for this campaign."));
        }

        // ------------------------------------------
        // Ask Meta for the approved template definition (language, header type, variables).
        // This also stops us from blasting a template that is not approved.
        // ------------------------------------------
        const metaTemplateName = isMetaOnly ? campaign.metaTemplateName : toMetaName(template.name);

        const tplRes = await fetch(
            `${GRAPH}/${config.wabaId}/message_templates?name=${encodeURIComponent(metaTemplateName)}`,
            { headers: { Authorization: `Bearer ${config.accessToken}` } }
        );
        const tplData = await tplRes.json();
        const metaTemplate = tplData.data?.find((t) => t.name === metaTemplateName && t.status === "APPROVED");
        if (!metaTemplate) {
            return next(new ApiError(400, `Template '${metaTemplateName}' is not approved by Meta yet or does not exist.`));
        }

        const languageCode = metaTemplate.language || "en_US";
        const headerDef = metaTemplate.components?.find((c) => c.type === "HEADER");
        const bodyDef = metaTemplate.components?.find((c) => c.type === "BODY");

        // Media header (image / video / document)
        let headerComponent = null;
        if (headerDef && headerDef.format && headerDef.format.toUpperCase() !== "TEXT") {
            const fmt = headerDef.format.toLowerCase(); // image | video | document
            const fileName = template?.whatsappFileName || "Document";
            const rawLink = isMetaOnly ? campaign.headerMediaUrl : firstMediaUrl(template.whatsappImage);
            const publicLink = rawLink && !isMetaPreviewUrl(rawLink) ? rawLink : null;

            let mediaObj = null;

            if (publicLink) {
                mediaObj = { link: publicLink };
            } else if (isMetaOnly) {
                // Prefer the fresh sample URL from Meta over a potentially expired DB preview URL
                const sampleUrl =
                    headerDef.example?.header_handle?.[0] ||
                    (rawLink && isMetaPreviewUrl(rawLink) ? rawLink : null);

                if (!sampleUrl || !sampleUrl.startsWith("http")) {
                    return next(
                        new ApiError(400, `This template needs a ${fmt} header, and no sample media was returned by Meta.`)
                    );
                }
                try {
                    const mediaId = await uploadMetaSampleToMediaId(sampleUrl, fmt, config, fileName);
                    mediaObj = { id: mediaId };
                } catch (mediaErr) {
                    return next(new ApiError(400, mediaErr.message));
                }
            } else {
                return next(new ApiError(400, `This template needs a ${fmt} header, but no file link is set for it.`));
            }

            if (fmt === "document") {
                mediaObj.filename = fileName;
            }

            headerComponent = {
                type: "header", // Meta send API expects lowercase
                parameters: [{
                    type: fmt,
                    [fmt]: mediaObj
                }]
            };
        }

        const bodyVarCount = (bodyDef?.text?.match(/\{\{[^}]+\}\}/g) || []).length;

        // Fetch valid customers
        const customers = await prisma.customer.findMany({
            where: { id: { in: targetIds } },
            select: { id: true, ContactNumber: true, CountryCode: true, customerName: true }
        });

        // Create the Analytics Tracking Session
        const session = await prisma.whatsAppCampaignSession.create({
            data: {
                campaignId,
                adminId,
                status: "RUNNING",
                totalRecipients: customers.length
            }
        });

        // Mark campaign as completed if it was a draft
        await prisma.whatsAppCampaign.update({
            where: { id: campaignId },
            data: { status: "COMPLETED" }
        });

        const debug = [];

        // ==========================================
        // BACKGROUND PROCESSING: Send Templates
        // ==========================================
        for (const customer of customers) {
            const cleanPhone = toWaNumber(customer.ContactNumber, customer.CountryCode);
            if (!cleanPhone) {
                debug.push({
                    customerId: customer.id,
                    skipped: "empty phone",
                    raw: customer.ContactNumber,
                    cc: customer.CountryCode
                });
                continue;
            }

            try {
                const components = [];
                if (headerComponent) components.push(headerComponent);
                if (bodyVarCount > 0) {
                    components.push({
                        type: "body",
                        // {{1}} = customer name, any further variables get a neutral fallback
                        parameters: Array.from({ length: bodyVarCount }, (_, i) => ({
                            type: "text",
                            text: i === 0 ? (customer.customerName || "Customer") : "Details"
                        }))
                    });
                }

                const metaRes = await fetch(
                    `${GRAPH}/${config.phoneNumberId}/messages`,
                    {
                        method: "POST",
                        headers: {
                            "Authorization": `Bearer ${config.accessToken}`,
                            "Content-Type": "application/json"
                        },
                        body: JSON.stringify({
                            messaging_product: "whatsapp",
                            to: cleanPhone,
                            type: "template",
                            template: {
                                name: metaTemplateName,
                                language: { code: languageCode },
                                components: components.length > 0 ? components : undefined
                            }
                        })
                    }
                );

                const metaData = await metaRes.json();
                debug.push({ cleanPhone, status: metaRes.status, metaData });

                if (metaData.error) {
                    console.error(`❌ [CAMPAIGN SEND ERROR] ${cleanPhone}:`, metaData.error.message);
                    recordSend({ adminId, channel: "whatsapp_meta", source: "campaign", recipient: cleanPhone, customerId: customer.id, status: "failed", error: String(metaData.error.message).slice(0, 500) });
                    await prisma.whatsAppCampaignSession.update({
                        where: { id: session.id }, data: { failed: { increment: 1 } }
                    });
                } else {
                    recordSend({ adminId, channel: "whatsapp_meta", source: "campaign", recipient: cleanPhone, customerId: customer.id, providerMessageId: metaData.messages[0].id, status: "sent" });
                    // Save to DB so Webhooks can track it later
                    await prisma.whatsAppMessage.create({
                        data: {
                            adminId,
                            phoneKey: cleanPhone.slice(-10),
                            waId: metaData.messages[0].id,
                            fromMe: true,
                            type: "template",
                            body: `Campaign Sent: ${template ? template.name : metaTemplateName}`,
                            status: "sent",
                            isRead: true,
                            source: "meta",
                            campaignSessionId: session.id, // Links message to Insights Dashboard
                            timestamp: new Date()
                        }
                    });

                    await prisma.whatsAppCampaignSession.update({
                        where: { id: session.id }, data: { sent: { increment: 1 } }
                    });
                }
            } catch (err) {
                recordSend({ adminId, channel: "whatsapp_meta", source: "campaign", recipient: cleanPhone, customerId: customer.id, status: "failed", error: String(metaData.error.message).slice(0, 500) }); debug.push({ cleanPhone, crash: err.message });
                console.error("Bulk Send Error for", cleanPhone, err.message);
            }
        }

        // Complete Session
        await prisma.whatsAppCampaignSession.update({
            where: { id: session.id },
            data: { status: "COMPLETED", completedAt: new Date() }
        });

        res.status(200).json({
            success: true,
            message: "Campaign finished (debug mode).",
            sessionId: session.id,
            targetIdsCount: targetIds.length,
            customersFound: customers.length,
            metaTemplateName,
            languageCode,
            bodyVarCount,
            debug
        });

    } catch (err) {
        console.error("Start Campaign Error:", err.message);
        if (!res.headersSent) next(new ApiError(500, "Failed to start campaign"));
    }
};

// ==========================================
// 4. DELETE DRAFT CAMPAIGN
// ==========================================
export const deleteCampaign = async (req, res, next) => {
    try {
        const adminId = req.admin.id;
        const { campaignId } = req.params;

        const campaign = await prisma.whatsAppCampaign.findUnique({
            where: { id: campaignId, adminId },
            include: { sessions: true }
        });

        if (!campaign) return next(new ApiError(404, "Campaign not found."));
        if (campaign.sessions.length > 0) return next(new ApiError(400, "Cannot delete a campaign that has been executed."));

        await prisma.whatsAppCampaign.delete({ where: { id: campaignId } });
        res.status(200).json({ success: true, message: "Campaign deleted." });
    } catch (err) {
        next(new ApiError(500, "Failed to delete campaign"));
    }
};