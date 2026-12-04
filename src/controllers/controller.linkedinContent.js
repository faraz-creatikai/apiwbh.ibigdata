import prisma from "../config/prismaClient.js";
import ApiError from "../utils/ApiError.js";
import { getInsightsSafely, serializePosts } from "../utils/social-content/miningInsights.js";
import { getApifyClientForAdmin } from "../utils/social-content/apifyClient.js";

const DEFAULT_LI_ACTOR = "harvestapi/linkedin-profile-search";

/* ═══════════════════════════════════════════════
   MAPPER: Universal LinkedIn Post & Profile Normalizer
   Handles HarvestAPI, Curious Coder, Apify, PhantomBuster, etc.
════════════════════════════════════════════════ */
const str = (v) => (typeof v === "string" ? v.trim() : "");

// Safely extracts a URL string whether the actor returns a string,
// { url: "..." }, or an array of image objects.
const imgUrl = (...vals) => {
  for (const v of vals) {
    if (!v) continue;
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "object") {
      if (Array.isArray(v) && v.length > 0) {
        const first = v[v.length - 1]; // usually highest resolution
        const nested = imgUrl(first?.url, first?.rootUrl, first);
        if (nested) return nested;
      }
      const direct =
        str(v.url) ||
        str(v.src) ||
        str(v.imageUrl) ||
        str(v.pictureUrl) ||
        str(v.avatarUrl);
      if (direct) return direct;
    }
  }
  return null;
};

const num = (...vals) => {
  for (const v of vals) {
    if (typeof v === "number" && !isNaN(v)) return v;
    if (typeof v === "string" && v.trim() !== "" && !isNaN(Number(v))) return Number(v);
  }
  return 0;
};

const parseDate = (p) => {
  const raw =
    p.postedAt?.timestamp ??
    p.postedAt?.date ??
    p.postedAt ??
    p.postedAtISO ??
    p.postedDate ??
    p.publishedAt ??
    p.createdAt ??
    p.date ??
    p.timestamp ??
    null;
  if (!raw) return null;
  const d = new Date(raw);
  return isNaN(d.getTime()) ? null : d;
};

const extractMedia = (p) => {
  const out = [];
  const push = (v) => {
    const u = imgUrl(v);
    if (u) out.push(u);
  };
  if (Array.isArray(p.postImages)) p.postImages.forEach(push);
  if (Array.isArray(p.images)) p.images.forEach(push);
  if (Array.isArray(p.media)) p.media.forEach(push);
  if (p.image) push(p.image);
  if (p.postVideo) push(p.postVideo?.thumbnailUrl || p.postVideo?.videoUrl || p.postVideo);
  if (p.video) push(p.video?.thumbnailUrl || p.video?.url || p.video);
  return [...new Set(out)];
};

const isPostItem = (p, url) =>
  /\/(posts|feed\/update|pulse|recent-activity)\//i.test(url) ||
  p.type === "post" ||
  p.contentType === "post" ||
  !!(p.postedAt || p.postedAtISO || p.engagement || p.activityId || p.shareUrn) ||
  p.numLikes != null ||
  p.likesCount != null ||
  p.totalReactionCount != null;

const mapItem = (p) => {
  const url =
    str(p.linkedinUrl) ||
    str(p.postUrl) ||
    str(p.profileUrl) ||
    str(p.url) ||
    str(p.navigationUrl) ||
    str(p.inputUrl);
  if (!url) return null;

  /* ── POST ── */
  if (isPostItem(p, url)) {
    const a = typeof p.author === "object" && p.author ? p.author : {};
    const text =
      str(p.content) ||
      str(p.text) ||
      str(p.commentary) ||
      str(p.postText) ||
      str(p.description) ||
      str(p.title);
    const media = extractMedia(p);
    if (!text && media.length === 0) return null;

    const likes = num(
      p.engagement?.likes,
      p.likesCount,
      p.numLikes,
      p.reactions,
      p.totalReactionCount,
      p.likeCount
    );
    const comments = num(
      p.engagement?.comments,
      p.commentsCount,
      p.numComments,
      p.commentCount
    );
    const shares = num(
      p.engagement?.shares,
      p.sharesCount,
      p.numShares,
      p.reposts,
      p.repostCount
    );

    return {
      contentType: "post",
      url,
      externalId:
        str(p.id) ||
        str(p.activityId) ||
        str(p.urn) ||
        str(p.shareUrn) ||
        str(p.entityUrn) ||
        null,
      name:
        str(a.name) ||
        str(a.fullName) ||
        str(p.author) ||
        str(p.authorName) ||
        str(p.actorName) ||
        null,
      headline:
        str(a.info) ||
        str(a.headline) ||
        str(a.occupation) ||
        str(p.authorHeadline) ||
        str(p.authorTitle) ||
        null,
      text: text || null,
      jobTitle: null,
      company: null,
      location: null,
      photo: imgUrl(
        a.avatar,
        a.photo,
        a.profilePic,
        a.profilePicture,
        a.pictureUrl,
        a.image,
        p.authorAvatar,
        p.authorPhoto,
        p.authorProfilePic,
        p.authorImage
      ),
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
    str(p.name) ||
    str(p.title);

  const current =
    (Array.isArray(p.currentPosition) && p.currentPosition[0]) ||
    (Array.isArray(p.positions) && p.positions[0]) ||
    (Array.isArray(p.experience) && p.experience[0]) ||
    null;

  const headline = str(p.headline) || str(p.occupation) || str(p.subTitle);
  if (!name && !headline) return null;

  return {
    contentType: "profile",
    url,
    externalId:
      str(p.publicIdentifier) ||
      str(p.id) ||
      str(p.profileId) ||
      str(p.entityUrn) ||
      null,
    name: name || null,
    headline: headline || null,
    text: str(p.about) || str(p.summary) || str(p.bio) || null,
    jobTitle:
      str(current?.position) ||
      str(current?.title) ||
      str(p.jobTitle) ||
      str(p.position) ||
      str(p.role) ||
      null,
    company:
      str(current?.companyName) ||
      str(current?.company) ||
      str(p.companyName) ||
      str(p.company) ||
      str(p.organization) ||
      null,
    location:
      str(p.location?.linkedinText) ||
      str(p.location?.parsed?.text) ||
      str(p.location?.default) ||
      str(p.location) ||
      str(p.geoLocation) ||
      str(p.city) ||
      null,
    photo: imgUrl(
      p.photo,
      p.profilePic,
      p.profilePicHighQuality,
      p.profilePicture,
      p.profilePictureUrl,
      p.pictureUrl,
      p.avatar,
      p.avatarUrl,
      p.imgUrl,
      p.image,
      p.imageUrl,
      p.profileImage,
      p.displayPictureUrl
    ),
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

const toAiItem = (c) => ({
  title: (c.headline || c.jobTitle || "").slice(0, 120),
  text: (c.text || c.headline || "").replace(/\n+/g, " ").trim().slice(0, 300),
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
  const posts = items.filter((c) => c.contentType === "post" && c.text);
  const profiles = items.filter(
    (c) => c.contentType === "profile" && (c.text || c.headline)
  );

  // Use posts if available; otherwise fall back to profile headlines/bios so insights never return empty
  const aiInput = (posts.length > 0 ? posts : profiles)
    .slice(0, 20)
    .map(toAiItem);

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
     actorId?: string,     // optional per-request actor override
     extraInput?: object,  // merged on top of the generated input
     rawInput?: object     // if set, sent to the actor exactly as-is
   }
════════════════════════════════════════════════ */
export const scrapeLinkedinContent = async (req, res, next) => {
  try {
    const {
      keywords = [],
      location,
      urls = [],
      limit,
      actorId,
      extraInput,
      rawInput,
    } = req.body;

    const { client, linkedinActorId } = await getApifyClientForAdmin(req.admin?.id);
    const activeActorId = str(actorId) || str(linkedinActorId) || DEFAULT_LI_ACTOR;

    const hasUrls = Array.isArray(urls) && urls.length > 0;
    const terms =
      Array.isArray(keywords) && keywords.length > 0 ? keywords : ["real estate investor"];
    const maxItems = typeof limit === "number" ? limit : 10;
    const loc = location?.trim();

    // Superset of field names common LinkedIn actors use.
    // Note: profileScraperMode "Full" ensures profile photos/details are fetched on HarvestAPI actors.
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

    const run = await client.actor(activeActorId).call(input);
    const { items } = await client
      .dataset(run.defaultDatasetId)
      .listItems({ limit: Math.max(maxItems, 50) });

    console.log(`linkedin [${activeActorId}] items length:`, items.length);

    const searchLabel = hasUrls ? "urls" : terms.join(" ");
    const cleaned = [];

    for (const raw of items || []) {
      try {
        const mapped = mapItem(raw);
        if (!mapped) continue;

        const data = {
          ...mapped,
          searchQuery: searchLabel,
          source: "linkedin",
          scrapedAt: new Date(),
        };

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
      actorUsed: activeActorId,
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