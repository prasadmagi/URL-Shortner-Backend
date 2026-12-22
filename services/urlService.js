const bcrypt = require("bcrypt");
const prisma = require("../config/database");
const { generateShortCode, formatUrl } = require("../utils/helpers");
const { createUrlSchema } = require("../validation/urlValidation");
const { indexUrlForRag } = require("../ai/rag");

/**
 * Create a shortened URL for either an authenticated user or an anonymous guest (2 URL IP limit).
 * Throws an Error with `.statusCode` on validation, conflict, or limit errors.
 */
async function createShortUrl({ longUrl, customAlias, password, userId, clientIp }) {
  const parsed = createUrlSchema.safeParse({
    longUrl,
    customAlias: customAlias || undefined,
    password: password || undefined,
  });

  if (!parsed.success) {
    const err = new Error(parsed.error.issues[0].message);
    err.statusCode = 400;
    throw err;
  }

  let shortCode = parsed.data.customAlias;
  if (shortCode) {
    const existingUrl = await prisma.url.findUnique({ where: { shortCode } });
    if (existingUrl) {
      const err = new Error("Custom alias is already taken. Please choose another one.");
      err.statusCode = 409;
      throw err;
    }
  } else {
    shortCode = generateShortCode();
  }

  const hashedPassword = parsed.data.password
    ? await bcrypt.hash(parsed.data.password, 10)
    : null;

  if (!userId) {
    const ipUrlCount = await prisma.url.count({
      where: { ipAddress: clientIp, userId: null },
    });

    if (ipUrlCount >= 2) {
      const err = new Error("You've reached the 2 URL limit. Now you have to login to create more.");
      err.statusCode = 403;
      throw err;
    }

    const created = await prisma.url.create({
      data: {
        shortCode,
        longUrl: parsed.data.longUrl,
        ipAddress: clientIp,
        password: hashedPassword,
      },
    });

    try {
      await indexUrlForRag(created.id, created.longUrl);
    } catch (err) {
      console.warn(`[RAG] Indexing skipped for ${shortCode}:`, err.message);
    }

    return {
      message: "URL shortened successfully (anonymous)",
      shortUrl: formatUrl(shortCode),
      shortCode,
      longUrl: parsed.data.longUrl,
      isAnonymous: true,
    };
  }

  const created = await prisma.url.create({
    data: {
      shortCode,
      longUrl: parsed.data.longUrl,
      userId,
      password: hashedPassword,
    },
  });

  try {
    await indexUrlForRag(created.id, created.longUrl);
  } catch (err) {
    console.warn(`[RAG] Indexing skipped for ${shortCode}:`, err.message);
  }

  return {
    message: "URL shortened successfully",
    shortUrl: formatUrl(shortCode),
    shortCode,
    longUrl: parsed.data.longUrl,
    isAnonymous: false,
  };
}

/**
 * Get total URL count and total clicks for a user.
 */
async function getUserStats(userId) {
  const [totalUrls, clicksAgg] = await Promise.all([
    prisma.url.count({ where: { userId } }),
    prisma.url.aggregate({
      where: { userId },
      _sum: { clicks: true },
    }),
  ]);

  return {
    totalUrls,
    totalClicks: clicksAgg._sum.clicks || 0,
  };
}

/**
 * Get top N most clicked URLs for a user.
 */
async function getTopUrls(userId, limit = 5) {
  const urls = await prisma.url.findMany({
    where: { userId },
    orderBy: { clicks: "desc" },
    take: limit,
    select: {
      shortCode: true,
      longUrl: true,
      clicks: true,
      createdAt: true,
    },
  });

  return urls.map((u) => ({
    ...u,
    shortUrl: formatUrl(u.shortCode),
  }));
}

/**
 * Get detailed analytics (including country breakdown) for a single URL owned by userId (or any if isAdmin).
 */
async function getUrlAnalyticsForUser({ shortCode, userId, isAdmin = false }) {
  const url = await prisma.url.findUnique({
    where: { shortCode },
    include: {
      analytics: {
        select: { country: true, clickedAt: true },
        orderBy: { clickedAt: "desc" },
        take: 100,
      },
    },
  });

  if (!url) {
    const err = new Error("URL not found");
    err.statusCode = 404;
    throw err;
  }

  if (!isAdmin && url.userId !== userId) {
    const err = new Error("Not authorized to view analytics for this URL");
    err.statusCode = 403;
    throw err;
  }

  const byCountry = {};
  for (const entry of url.analytics) {
    const key = entry.country || "Unknown";
    byCountry[key] = (byCountry[key] || 0) + 1;
  }

  return {
    shortCode: url.shortCode,
    shortUrl: formatUrl(url.shortCode),
    longUrl: url.longUrl,
    totalClicks: url.clicks,
    hasPassword: Boolean(url.password),
    createdAt: url.createdAt,
    clicksByCountry: byCountry,
  };
}

/**
 * Delete a URL owned by userId.
 */
async function deleteUserUrl({ shortCode, userId }) {
  const url = await prisma.url.findUnique({ where: { shortCode } });
  if (!url) {
    const err = new Error("URL not found");
    err.statusCode = 404;
    throw err;
  }

  if (url.userId !== userId) {
    const err = new Error("Not authorized to delete this URL");
    err.statusCode = 403;
    throw err;
  }

  await prisma.url.delete({ where: { shortCode } });
  return { message: "URL deleted successfully", shortCode };
}

/**
 * Get global system stats (Admin only).
 */
async function getAdminSystemStats() {
  const [totalUsers, totalUrls, activeUsers, clicksAgg] = await Promise.all([
    prisma.user.count(),
    prisma.url.count(),
    prisma.user.count({ where: { urls: { some: {} } } }),
    prisma.url.aggregate({ _sum: { clicks: true } }),
  ]);

  return {
    totalUsers,
    activeUsers,
    totalUrls,
    totalClicks: clicksAgg._sum.clicks || 0,
  };
}

module.exports = {
  createShortUrl,
  getUserStats,
  getTopUrls,
  getUrlAnalyticsForUser,
  deleteUserUrl,
  getAdminSystemStats,
};
