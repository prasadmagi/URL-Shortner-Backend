const dns = require("dns").promises;
const net = require("net");
const cheerio = require("cheerio");
const prisma = require("../config/database");
const { createGroqModel } = require("./llm");

const MAX_TEXT_LENGTH = 10000;
const CHUNK_SIZE = 500;
const CHUNK_OVERLAP = 80;
const MAX_CHUNKS_PER_URL = 20;
const FETCH_TIMEOUT_MS = 4500;

/**
 * Returns true if an IPv4 or IPv6 address is loopback, private, link-local, or reserved.
 */
function isPrivateOrReservedIp(ip) {
  if (!ip) return true;
  const normalized = ip.replace(/^::ffff:/, "");

  if (net.isIPv4(normalized)) {
    const parts = normalized.split(".").map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // Cloud metadata / link-local
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a >= 224) return true; // Multicast / reserved
    return false;
  }

  if (net.isIPv6(normalized)) {
    const lower = normalized.toLowerCase();
    if (lower === "::1" || lower === "::") return true;
    if (lower.startsWith("fc") || lower.startsWith("fd")) return true; // Unique local
    if (lower.startsWith("fe80")) return true; // Link-local
    return false;
  }

  return true;
}

/**
 * Validate URL scheme and resolve DNS to prevent SSRF against internal/private networks.
 */
async function assertSafePublicUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid URL format");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only HTTP/HTTPS URLs are supported for RAG indexing");
  }

  const hostname = parsed.hostname.toLowerCase();
  if (
    hostname === "localhost" ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal")
  ) {
    throw new Error("Blocked internal hostname");
  }

  if (net.isIP(hostname)) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new Error("Blocked private or reserved IP address");
    }
    return parsed.toString();
  }

  const records = await dns.lookup(hostname, { all: true });
  if (!records || records.length === 0) {
    throw new Error("DNS resolution failed");
  }
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new Error("Blocked URL resolving to private/reserved IP");
    }
  }

  return parsed.toString();
}

/**
 * Split text into overlapping chunks capped at MAX_CHUNKS_PER_URL.
 */
function splitIntoChunks(text, chunkSize = CHUNK_SIZE, overlap = CHUNK_OVERLAP) {
  const chunks = [];
  if (!text) return chunks;

  let start = 0;
  while (start < text.length && chunks.length < MAX_CHUNKS_PER_URL) {
    const end = Math.min(start + chunkSize, text.length);
    const slice = text.slice(start, end).trim();
    if (slice) {
      chunks.push(slice);
    }
    if (end >= text.length) break;
    start = end - overlap;
  }
  return chunks;
}

/**
 * Extract readable keywords from a URL's hostname and pathname as a fallback when scraping is blocked.
 */
function extractUrlMetadataText(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const hostParts = u.hostname.replace(/^www\./, "").split(".");
    const pathParts = u.pathname
      .split(/[\/\-_+.]+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 1);
    return `URL: ${u.hostname}${u.pathname} — Keywords: ${[...hostParts, ...pathParts].join(" ")}`;
  } catch {
    return `URL: ${rawUrl}`;
  }
}

/**
 * Fetch webpage, extract clean text, store chunks in UrlChunk, and save a short summary on Url.
 * Falls back to URL metadata keywords if the target site blocks scraping or times out.
 */
async function indexUrlForRag(urlId, longUrl) {
  const safeUrl = await assertSafePublicUrl(longUrl);
  const urlMetaText = extractUrlMetadataText(safeUrl);

  let pageTitle = null;
  let combinedText = "";

  try {
    const response = await fetch(safeUrl, {
      method: "GET",
      redirect: "follow",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
      },
    });

    if (response.ok) {
      const contentType = (response.headers.get("content-type") || "").toLowerCase();
      if (
        contentType.includes("text/html") ||
        contentType.includes("application/xhtml+xml") ||
        contentType.includes("text/plain")
      ) {
        const rawBody = await response.text();
        let metaDescription = "";
        let bodyText = "";

        if (contentType.includes("text/plain")) {
          bodyText = rawBody;
        } else {
          const $ = cheerio.load(rawBody);
          pageTitle = $("title").first().text().replace(/\s+/g, " ").trim() || null;
          metaDescription =
            $('meta[name="description"]').attr("content")?.trim() ||
            $('meta[property="og:description"]').attr("content")?.trim() ||
            "";

          $("script, style, noscript, svg, iframe, nav, footer, header").remove();
          bodyText = $("body").text() || $.root().text();
        }

        combinedText = [pageTitle, metaDescription, bodyText]
          .filter(Boolean)
          .join(" — ")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, MAX_TEXT_LENGTH);
      }
    }
  } catch (fetchErr) {
    console.warn(`[RAG] Fetch fallback for urlId=${urlId}:`, fetchErr.message);
  }

  // Always include URL metadata keywords; if scraping failed/blocked, use metadata alone
  const finalContent =
    combinedText && combinedText.length >= 30
      ? `${urlMetaText} — ${combinedText}`.slice(0, MAX_TEXT_LENGTH)
      : urlMetaText;

  const chunks = splitIntoChunks(finalContent);
  if (chunks.length === 0) {
    return { urlId, pageTitle, chunksStored: 0, hasSummary: false };
  }

  // Replace any prior chunks for this URL and save fresh ones
  await prisma.$transaction([
    prisma.urlChunk.deleteMany({ where: { urlId } }),
    prisma.urlChunk.createMany({
      data: chunks.map((content, index) => ({
        urlId,
        chunkIndex: index,
        content,
      })),
    }),
  ]);

  // Generate a concise 1-2 sentence summary with Groq (only when full page content was extracted)
  let summary = null;
  try {
    if (process.env.GROQ_API_KEY && combinedText && combinedText.length >= 60) {
      const model = createGroqModel();
      const preview = combinedText.slice(0, 1500);
      const res = await model.invoke([
        {
          role: "system",
          content:
            "Summarize the following webpage content in 1 to 2 concise sentences. Be factual and do not invent details.",
        },
        { role: "user", content: preview },
      ]);
      if (typeof res?.content === "string" && res.content.trim()) {
        summary = res.content.trim().slice(0, 500);
      }
    }
  } catch (llmErr) {
    console.warn(`[RAG] Summary generation skipped for urlId=${urlId}:`, llmErr.message);
  }

  await prisma.url.update({
    where: { id: urlId },
    data: {
      pageTitle: pageTitle ? pageTitle.slice(0, 255) : null,
      summary,
    },
  });

  return { urlId, pageTitle, chunksStored: chunks.length, hasSummary: Boolean(summary) };
}

/**
 * Build an OR-joined prefix tsquery string (e.g. "download:* | node:*") from a natural-language question,
 * stripping common filler words so extra words in the prompt don't break matching.
 */
function buildFlexibleTsQuery(question) {
  const stopWords = new Set([
    "a", "an", "and", "are", "as", "at", "be", "brief", "by", "can", "could",
    "describe", "details", "do", "does", "explain", "find", "for", "from",
    "give", "have", "has", "how", "i", "in", "info", "information", "is", "it",
    "link", "links", "me", "mention", "mentions", "my", "of", "on", "or",
    "page", "short", "shorten", "shortened", "show", "summarize", "summary",
    "talk", "talks", "tell", "that", "the", "this", "to", "url", "urls",
    "what", "where", "which", "who", "with", "about", "you", "your",
  ]);

  const tokens = (question || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !stopWords.has(w));

  const unique = [...new Set(tokens)].slice(0, 8);
  if (unique.length === 0) return null;
  return unique.map((t) => `${t}:*`).join(" | ");
}

/**
 * Retrieve relevant URL chunks using PostgreSQL Full-Text Search (with fallback to leading chunks / ILIKE).
 */
async function retrieveUrlContext({ question, shortCode, userId }) {
  const tsQueryStr = buildFlexibleTsQuery(question);

  if (shortCode) {
    const urlRecord = await prisma.url.findUnique({
      where: { shortCode },
      select: {
        id: true,
        shortCode: true,
        longUrl: true,
        pageTitle: true,
        summary: true,
        password: true,
        userId: true,
      },
    });

    if (!urlRecord) {
      return { found: false, error: `Short URL '${shortCode}' not found.` };
    }

    if (urlRecord.password && urlRecord.userId !== userId) {
      return {
        found: false,
        error: "This URL is password-protected and belongs to another user.",
      };
    }

    // PostgreSQL Full-Text Search scoped to this URL (flexible OR + prefix matching)
    let passages = [];
    if (tsQueryStr) {
      passages = await prisma.$queryRaw`
        SELECT "chunkIndex", "content",
               ts_rank(to_tsvector('english', "content"), to_tsquery('english', ${tsQueryStr})) AS rank
        FROM "UrlChunk"
        WHERE "urlId" = ${urlRecord.id}
          AND to_tsvector('english', "content") @@ to_tsquery('english', ${tsQueryStr})
        ORDER BY rank DESC, "chunkIndex" ASC
        LIMIT 4
      `;
    }

    // Fallback to leading chunks if query has no exact FTS keyword overlap (e.g., "summarize this")
    if (!passages || passages.length === 0) {
      passages = await prisma.urlChunk.findMany({
        where: { urlId: urlRecord.id },
        orderBy: { chunkIndex: "asc" },
        take: 3,
        select: { chunkIndex: true, content: true },
      });
    }

    return {
      found: true,
      shortCode: urlRecord.shortCode,
      longUrl: urlRecord.longUrl,
      pageTitle: urlRecord.pageTitle,
      summary: urlRecord.summary,
      passages: passages.map((p) => p.content),
      indexed: passages.length > 0 || Boolean(urlRecord.summary),
    };
  }

  // No shortCode provided: search across all URLs owned by the logged-in user
  if (!userId) {
    return {
      found: false,
      error: "Please provide a shortCode or log in to search across your saved URLs.",
    };
  }

  let matches = [];
  if (tsQueryStr) {
    matches = await prisma.$queryRaw`
      SELECT "shortCode", "longUrl", "pageTitle", "summary", "content", "rank"
      FROM (
        SELECT DISTINCT ON (u."id")
               u."shortCode", u."longUrl", u."pageTitle", u."summary", c."content", u."createdAt",
               ts_rank(
                 to_tsvector('english', coalesce(u."pageTitle", '') || ' ' || coalesce(u."summary", '') || ' ' || c."content"),
                 to_tsquery('english', ${tsQueryStr})
               ) AS rank
        FROM "UrlChunk" c
        INNER JOIN "Url" u ON u."id" = c."urlId"
        WHERE u."userId" = ${userId}
          AND to_tsvector('english', coalesce(u."pageTitle", '') || ' ' || coalesce(u."summary", '') || ' ' || c."content")
              @@ to_tsquery('english', ${tsQueryStr})
        ORDER BY u."id", rank DESC, c."chunkIndex" ASC
      ) sub
      ORDER BY "rank" DESC, "createdAt" DESC
      LIMIT 4
    `;
  }

  if (!matches || matches.length === 0) {
    // Fallback: search Url.longUrl, pageTitle, and summary directly using extracted keywords
    const terms = (question || "")
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter(
        (w) =>
          w.length >= 3 &&
          ![
            "which",
            "short",
            "url",
            "link",
            "links",
            "give",
            "info",
            "about",
            "regarding",
            "what",
            "does",
            "have",
            "that",
            "this",
            "from",
            "with",
          ].includes(w)
      );

    if (terms.length > 0) {
      const urlFallback = await prisma.url.findMany({
        where: {
          userId,
          OR: terms.flatMap((t) => [
            { longUrl: { contains: t, mode: "insensitive" } },
            { pageTitle: { contains: t, mode: "insensitive" } },
            { summary: { contains: t, mode: "insensitive" } },
          ]),
        },
        orderBy: { createdAt: "desc" },
        take: 4,
        select: { shortCode: true, longUrl: true, pageTitle: true, summary: true },
      });

      if (urlFallback.length > 0) {
        return {
          found: true,
          matches: urlFallback.map((u) => ({
            shortCode: u.shortCode,
            longUrl: u.longUrl,
            pageTitle: u.pageTitle,
            summary: u.summary,
            passage: u.summary || u.pageTitle || u.longUrl,
          })),
        };
      }
    }

    return {
      found: false,
      error: "No matching content found across your shortened URLs. Try specifying a shortCode.",
    };
  }

  return {
    found: true,
    matches: matches.map((m) => ({
      shortCode: m.shortCode,
      longUrl: m.longUrl,
      pageTitle: m.pageTitle,
      summary: m.summary,
      passage: m.content,
    })),
  };
}

module.exports = {
  indexUrlForRag,
  retrieveUrlContext,
};
