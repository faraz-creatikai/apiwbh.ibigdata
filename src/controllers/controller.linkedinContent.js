import prisma from "../config/prismaClient.js";
import ApiError from "../utils/ApiError.js";
import { getInsightsSafely, serializePosts } from "../utils/social-content/miningInsights.js";
import { getApifyClientForAdmin } from "../utils/social-content/apifyClient.js";

/* ═══════════════════════════════════════════════
   MAPPER: detects post vs profile from the item's shape,
   so changing the actor ID needs no code change.
════════════════════════════════════════════════ */
const str = (v) => (typeof v === "string" ? v.trim() : "");
const num = (...vals) => {
  for (const v of vals) if (typeof v === "number" && !isNaN(v)) return v;
  return 0;
};

const parseDate = (p) => {
  const raw =
    p.postedAt?.timestamp ?? p.postedAt?.date ?? p.postedAt ??
    p.postedAtISO ?? p.postedDate ?? p.timestamp ?? null;
  if (!raw) return null;
  const d = new Date(raw);
  return isNaN(d.getTime()) ? null : d;
};

const extractMedia = (p) => {
  const out = [];
  const push = (v) => v && out.push(v);
  if (Array.isArray(p.postImages)) p.postImages.forEach((i) => push(i?.url || i));
  if (Array.isArray(p.images)) p.images.forEach((i) => push(i?.url || i));
  if (p.postVideo) push(p.postVideo?.thumbnailUrl || p.postVideo?.videoUrl);
  if (Array.isArray(p.media)) p.media.forEach((m) => push(m?.url || m));
  return [...new Set(out.filter((m) => typeof m === "string"))];
};

const isPostItem = (p, url) =>
  /\/(posts|feed\/update|pulse)\//i.test(url) ||
  !!(p.postedAt || p.engagement || p.activityId) ||
  p.numLikes != null ||
  p.likesCount != null;

const mapItem = (p) => {
  const url = str(p.linkedinUrl) || str(p.postUrl) || str(p.profileUrl) || str(p.url);
  if (!url) return null;

  /* ── POST ── */
  if (isPostItem(p, url)) {
    const a = typeof p.author === "object" && p.author ? p.author : {};
    const text = str(p.content) || str(p.text) || str(p.commentary) || str(p.postText);
    const media = extractMedia(p);
    if (!text && media.length === 0) return null;

    const likes = num(p.engagement?.likes, p.likesCount, p.numLikes, p.reactions);
    const comments = num(p.engagement?.comments, p.commentsCount, p.numComments);
    const shares = num(p.engagement?.shares, p.sharesCount, p.numShares, p.reposts);

    return {
      contentType: "post",
      url,
      externalId: str(p.id) || str(p.activityId) || str(p.urn) || null,
      name: str(a.name) || str(p.author) || str(p.authorName) || null,
      headline: str(a.info) || str(a.headline) || str(p.authorHeadline) || null,
      text: text || null,
      jobTitle: null,
      company: null,
      location: null,
      photo: str(a.avatar?.url) || str(a.photo) || null,
      likes,
      comments,
      shares,
      engagementScore: likes + comments * 3 + shares * 2,
      media,
      postedAt: parseDate(p),
    };
  }

  /* ── PROFILE ── */
  const name =
    str(p.fullName) ||
    [p.firstName, p.lastName].filter(Boolean).join(" ").trim() ||
    str(p.name);
  const current = Array.isArray(p.currentPosition) ? p.currentPosition[0] : null;
  const headline = str(p.headline) || str(p.occupation);
  if (!name && !headline) return null;

  return {
    contentType: "profile",
    url,
    externalId: str(p.publicIdentifier) || str(p.id) || null,
    name: name || null,
    headline: headline || null,
    text: str(p.about) || str(p.summary) || null,
    jobTitle: str(current?.position) || str(p.jobTitle) || str(p.title) || null,
    company: str(current?.companyName) || str(p.companyName) || str(p.company) || null,
    location:
      str(p.location?.linkedinText) || str(p.location?.parsed?.text) ||
      str(p.location) || str(p.geoLocation) || null,
    photo: str(p.photo?.url) || str(p.profilePicture) || str(p.pictureUrl) || null,
    likes: 0,
    comments: 0,
    shares: 0,
    engagementScore: 0,
    media: null,
    postedAt: null,
  };
};

// only real posts go to the AI (profiles carry no demand signal)
const toAiPost = (c) => ({
  title: (c.headline || "").slice(0, 120),
  text: (c.text || "").replace(/\n+/g, " ").trim().slice(0, 300),
  source: "linkedin",
  author: c.name || "unknown",
  upvotes: c.likes || 0,
  comments: c.comments || 0,
  shares: c.shares || 0,
  engagementScore: c.engagementScore || 0,
  url: c.url,
  externalLink: null,
  preview: null,
  subreddit: null,
});

const buildResponse = async (rows, query) => {
  const items = serializePosts(rows);
  const aiInput = items
    .filter((c) => c.contentType === "post" && c.text)
    .slice(0, 20)
    .map(toAiPost);
  const { insights, warning } = await getInsightsSafely({ query, posts: aiInput });
  return { success: true, items, insights, warning };
};

/* ═══════════════════════════════════════════════
   READ
   ?contentType=post|profile (optional filter)
════════════════════════════════════════════════ */
export const getLinkedinContent = async (req, res, next) => {
  try {
    const { limit = 100, contentType } = req.query;
    const rows = await prisma.linkedinContent.findMany({
      where: contentType ? { contentType } : {},
      orderBy: { scrapedAt: "desc" },
      take: Number(limit),
    });
    res.json(await buildResponse(rows, "real estate trends"));
  } catch (error) {
    next(new ApiError(500, error.message));
  }
};

export const getLinkedinContentByQuery = async (req, res, next) => {
  try {
    const { query } = req.params;
    const { limit = 100, contentType } = req.query;

    const rows = await prisma.linkedinContent.findMany({
      where: {
        ...(contentType && { contentType }),
        ...(query && {
          OR: [
            { name: { contains: query } },
            { headline: { contains: query } },
            { text: { contains: query } },
            { jobTitle: { contains: query } },
            { company: { contains: query } },
            { location: { contains: query } },
          ],
        }),
      },
      orderBy: { scrapedAt: "desc" },
      take: Number(limit),
    });
    res.json(await buildResponse(rows, query));
  } catch (error) {
    next(new ApiError(500, error.message));
  }
};

/* ═══════════════════════════════════════════════
   SCRAPE
   Body: {
     keywords?: string[], location?: string, urls?: string[], limit?: number,
     extraInput?: object,  // merged on top of the generated input
     rawInput?: object     // if set, sent to the actor exactly as-is
   }
════════════════════════════════════════════════ */
export const scrapeLinkedinContent = async (req, res, next) => {
  try {
    const { keywords = [], location, urls = [], limit, extraInput, rawInput } = req.body;

    const { client, linkedinActorId } = await getApifyClientForAdmin(req.admin?.id);

    const hasUrls = Array.isArray(urls) && urls.length > 0;
    const terms =
      Array.isArray(keywords) && keywords.length > 0 ? keywords : ["real estate investor"];
    const maxItems = typeof limit === "number" ? limit : 20;
    const loc = location?.trim();

    // Superset of the field names common LinkedIn actors use. Actors ignore
    // fields they don't know. If yours rejects them, use `rawInput`.
    const generated = hasUrls
      ? {
          urls,
          targetUrls: urls,
          profileUrls: urls,
          postUrls: urls,
          startUrls: urls.map((url) => ({ url })),
        }
      : {
          searchQuery: terms.join(" "),
          searchQueries: terms,
          keywords: terms.join(" "),
          ...(loc && { location: loc, locations: [loc] }),
        };

    const input =
      rawInput && typeof rawInput === "object"
        ? rawInput
        : {
            ...generated,
            maxItems,
            maxPosts: maxItems,
            maxResults: maxItems,
            limit: maxItems,
            ...(extraInput && typeof extraInput === "object" ? extraInput : {}),
          };

    const run = await client.actor(linkedinActorId).call(input);
    const { items } = await client
      .dataset(run.defaultDatasetId)
      .listItems({ limit: 50 });

    console.log(" linkedin items length", items.length);

    const searchLabel = hasUrls ? "urls" : terms.join(" ");
    const cleaned = [];

    for (const raw of items || []) {
      try {
        const mapped = mapItem(raw);
        if (!mapped) continue;

        const data = { ...mapped, searchQuery: searchLabel, source: "linkedin", scrapedAt: new Date() };

        await prisma.linkedinContent.upsert({
          where: { url: data.url },
          update: data,
          create: data,
        });
        cleaned.push(data);
      } catch (err) {
        console.log("❌ Skip LinkedIn item:", err.message);
      }
    }

    return res.json({
      success: true,
      inserted: cleaned.length,
      profiles: cleaned.filter((c) => c.contentType === "profile").length,
      posts: cleaned.filter((c) => c.contentType === "post").length,
      items: cleaned,
      uncleaned: items,
    });
  } catch (error) {
    next(new ApiError(500, error.message));
  }
};