const prisma = require("../config/database");
const { createUrlSchema } = require("../validation/urlValidation");
const { generateShortCode, formatUrl } = require("../utils/helpers");
const bcrypt = require("bcrypt");
const { indexUrlForRag } = require("../ai/rag");

// Simple country detection from IP (uses Cloudflare/Vercel headers or falls back to null)
const getCountryFromRequest = (req) => {
  return (
    req.headers["cf-ipcountry"] || // Cloudflare
    req.headers["x-vercel-ip-country"] || // Vercel
    null
  );
};

const createUrl = async (req, res) => {
  try {
    const result = createUrlSchema.safeParse(req.body);
    if (!result.success) {
      return res.status(400).json({ error: result.error.issues[0].message });
    }

    const { longUrl, password, customAlias } = result.data;
    
    let shortCode = customAlias;
    if (shortCode) {
      // Check if custom alias is already taken
      const existingUrl = await prisma.url.findUnique({
        where: { shortCode },
      });
      if (existingUrl) {
        return res.status(409).json({ error: "Custom alias is already taken. Please choose another one." });
      }
    } else {
      shortCode = generateShortCode();
    }
    
    const clientIp = req.ip || req.headers["x-forwarded-for"] || "unknown";

    let hashedPassword = null;
    if (password) {
      hashedPassword = await bcrypt.hash(password, 10);
    }

    // Check if user is authenticated
    if (!req.user) {
      // Anonymous user - check IP limit
      const ipUrlCount = await prisma.url.count({
        where: { ipAddress: clientIp, userId: null },
      });

      if (ipUrlCount >= 2) {
        return res.status(403).json({
          error: "You've reached the 2 URL limit. Now you have to login to create more.",
        });
      }

      // Create anonymous URL
      const url = await prisma.url.create({
        data: {
          shortCode,
          longUrl,
          ipAddress: clientIp,
          password: hashedPassword,
        },
      });

      // Await indexing so serverless environments (Vercel) do not terminate it early
      try {
        await indexUrlForRag(url.id, url.longUrl);
      } catch (err) {
        console.warn(`[RAG] Indexing skipped for ${shortCode}:`, err.message);
      }

      return res.status(201).json({
        message: "URL shortened successfully (anonymous)",
        shortUrl: formatUrl(shortCode),
        shortCode,
        longUrl,
        isAnonymous: true,
      });
    }

    // Authenticated user - create with userId
    const url = await prisma.url.create({
      data: {
        shortCode,
        longUrl,
        userId: req.user.userId,
        password: hashedPassword,
      },
    });

    // Await indexing so serverless environments (Vercel) do not terminate it early
    try {
      await indexUrlForRag(url.id, url.longUrl);
    } catch (err) {
      console.warn(`[RAG] Indexing skipped for ${shortCode}:`, err.message);
    }

    res.status(201).json({
      message: "URL shortened successfully",
      shortUrl: formatUrl(shortCode),
      shortCode,
      longUrl,
    });
  } catch (error) {
    console.error(error, "error");
    res.status(500).json({ error: "Internal server error" });
  }
};

const getUserUrls = async (req, res) => {
  try {
    const urls = await prisma.url.findMany({
      where: { userId: req.user.userId },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        shortCode: true,
        longUrl: true,
        clicks: true,
        createdAt: true,
      },
    });

    res.status(200).json({ urls });
  } catch (error) {
    console.error(error, "error");
    res.status(500).json({ error: "Internal server error" });
  }
};

const getUrl = async (req, res) => {
  try {
    const { shortCode } = req.params;

    const url = await prisma.url.findUnique({
      where: { shortCode },
    });

    if (!url) {
      return res.status(404).json({ error: "URL not found" });
    }

    res.status(200).json({
      shortCode: url.shortCode,
      longUrl: url.longUrl,
      clicks: url.clicks,
      createdAt: url.createdAt,
    });
  } catch (error) {
    console.error(error, "error");
    res.status(500).json({ error: "Internal server error" });
  }
};

const deleteUrl = async (req, res) => {
  try {
    const { shortCode } = req.params;

    const url = await prisma.url.findUnique({
      where: { shortCode },
    });

    if (!url) {
      return res.status(404).json({ error: "URL not found" });
    }

    if (url.userId !== req.user.userId) {
      return res.status(403).json({ error: "Not authorized to delete this URL" });
    }

    await prisma.url.delete({
      where: { shortCode },
    });

    res.status(200).json({ message: "URL deleted successfully" });
  } catch (error) {
    console.error(error, "error");
    res.status(500).json({ error: "Internal server error" });
  }
};

const redirectUrl = async (req, res) => {
  try {
    const { shortCode } = req.params;
    const country = getCountryFromRequest(req);

    const url = await prisma.url.findUnique({
      where: { shortCode },
    });

    if (!url) {
      return res.status(404).json({ error: "URL not found" });
    }

    if (url.password) {
      const frontendUrl = process.env.FRONTEND_URL || "http://localhost:5173";
      return res.redirect(`${frontendUrl}/unlock/${shortCode}`);
    }

    // Create analytics record in background (fire and forget)
    prisma.clickAnalytics.create({
      data: {
        urlId: url.id,
        country,
      },
    }).catch(console.error);

    // Increment click count in background
    prisma.url.update({
      where: { shortCode },
      data: { clicks: { increment: 1 } },
    }).catch(console.error);

    return res.redirect(url.longUrl);
  } catch (error) {
    console.error(error, "error");
    res.status(500).json({ error: "Internal server error" });
  }
};

const verifyPassword = async (req, res) => {
  try {
    const { shortCode } = req.params;
    const { password } = req.body;

    const url = await prisma.url.findUnique({
      where: { shortCode },
    });

    if (!url) {
      return res.status(404).json({ error: "URL not found" });
    }

    if (!url.password) {
      return res.status(400).json({ error: "This URL is not password protected" });
    }

    const isMatch = await bcrypt.compare(password, url.password);
    if (!isMatch) {
      return res.status(401).json({ error: "Incorrect password" });
    }

    const country = getCountryFromRequest(req);

    // Create analytics record in background (fire and forget)
    prisma.clickAnalytics.create({
      data: {
        urlId: url.id,
        country,
      },
    }).catch(console.error);

    // Increment click count in background
    prisma.url.update({
      where: { shortCode },
      data: { clicks: { increment: 1 } },
    }).catch(console.error);

    res.status(200).json({ longUrl: url.longUrl });
  } catch (error) {
    console.error(error, "error");
    res.status(500).json({ error: "Internal server error" });
  }
};

module.exports = {
  createUrl,
  getUserUrls,
  getUrl,
  deleteUrl,
  redirectUrl,
  verifyPassword,
};