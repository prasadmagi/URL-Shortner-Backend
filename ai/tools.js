const { tool } = require("@langchain/core/tools");
const { z } = require("zod");
const {
  createShortUrl,
  getUserStats,
  getTopUrls,
  getUrlAnalyticsForUser,
  deleteUserUrl,
  getAdminSystemStats,
} = require("../services/urlService");
const { retrieveUrlContext } = require("./rag");

const shortenUrlTool = tool(
  async ({ longUrl, customAlias, password }, config) => {
    const { user, clientIp } = config?.configurable || {};
    try {
      const result = await createShortUrl({
        longUrl,
        customAlias,
        password,
        userId: user?.userId || null,
        clientIp: clientIp || "unknown",
      });
      return JSON.stringify(result);
    } catch (err) {
      return JSON.stringify({ error: err.message });
    }
  },
  {
    name: "shorten_url",
    description:
      "Shortens a long URL. Supports optional customAlias (3-20 alphanumeric/hyphen/underscore chars) and optional password protection.",
    schema: z.object({
      longUrl: z.string().describe("The full long URL to shorten (including http:// or https://)."),
      customAlias: z.string().optional().describe("Optional custom short code alias."),
      password: z.string().optional().describe("Optional password to protect the shortened URL."),
    }),
  }
);

const getUserStatsTool = tool(
  async (_input, config) => {
    const { user } = config?.configurable || {};
    if (!user?.userId) {
      return JSON.stringify({ error: "User is not logged in." });
    }
    const stats = await getUserStats(user.userId);
    return JSON.stringify(stats);
  },
  {
    name: "get_user_stats",
    description: "Gets the total number of URLs shortened and total clicks for the current logged-in user.",
    schema: z.object({}),
  }
);

const getTopUrlsTool = tool(
  async ({ limit = 5 }, config) => {
    const { user } = config?.configurable || {};
    if (!user?.userId) {
      return JSON.stringify({ error: "User is not logged in." });
    }
    const topUrls = await getTopUrls(user.userId, limit);
    return JSON.stringify({ topUrls });
  },
  {
    name: "get_top_urls",
    description: "Gets the top most clicked URLs for the current logged-in user.",
    schema: z.object({
      limit: z.number().int().min(1).max(20).optional().describe("Number of top URLs to return (default 5)."),
    }),
  }
);

const getUrlAnalyticsTool = tool(
  async ({ shortCode }, config) => {
    const { user } = config?.configurable || {};
    if (!user?.userId) {
      return JSON.stringify({ error: "User is not logged in." });
    }
    try {
      const analytics = await getUrlAnalyticsForUser({
        shortCode,
        userId: user.userId,
        isAdmin: user.role === "ADMIN",
      });
      return JSON.stringify(analytics);
    } catch (err) {
      return JSON.stringify({ error: err.message });
    }
  },
  {
    name: "get_url_analytics",
    description: "Gets detailed click analytics and country breakdown for a specific shortCode.",
    schema: z.object({
      shortCode: z.string().describe("The short code of the URL to inspect."),
    }),
  }
);

const deleteUrlTool = tool(
  async ({ shortCode }, config) => {
    const { user } = config?.configurable || {};
    if (!user?.userId) {
      return JSON.stringify({ error: "User is not logged in." });
    }
    try {
      const result = await deleteUserUrl({ shortCode, userId: user.userId });
      return JSON.stringify(result);
    } catch (err) {
      return JSON.stringify({ error: err.message });
    }
  },
  {
    name: "delete_url",
    description: "Deletes a shortened URL owned by the current logged-in user.",
    schema: z.object({
      shortCode: z.string().describe("The short code of the URL to delete."),
    }),
  }
);

const adminGetSystemStatsTool = tool(
  async (_input, config) => {
    const { user } = config?.configurable || {};
    if (!user || user.role !== "ADMIN") {
      return JSON.stringify({ error: "User is not an admin." });
    }
    const stats = await getAdminSystemStats();
    return JSON.stringify(stats);
  },
  {
    name: "admin_get_system_stats",
    description: "Gets global system stats (total users, active users, total urls, total clicks). Only allowed for ADMIN.",
    schema: z.object({}),
  }
);

const askUrlInfoTool = tool(
  async ({ question, shortCode }, config) => {
    const { user } = config?.configurable || {};
    try {
      const result = await retrieveUrlContext({
        question,
        shortCode,
        userId: user?.userId || null,
      });
      return JSON.stringify(result);
    } catch (err) {
      return JSON.stringify({ found: false, error: err.message });
    }
  },
  {
    name: "ask_url_info",
    description:
      "Answers questions about the content, title, or summary of a shortened URL using RAG. Pass shortCode if asking about a specific link, or omit shortCode to search across the logged-in user's shortened URLs.",
    schema: z.object({
      question: z.string().describe("The user's question about the URL content or topic."),
      shortCode: z.string().nullish().describe("Optional short code of a specific shortened URL."),
    }),
  }
);

const ALL_TOOLS = [
  shortenUrlTool,
  askUrlInfoTool,
  getUserStatsTool,
  getTopUrlsTool,
  getUrlAnalyticsTool,
  deleteUrlTool,
  adminGetSystemStatsTool,
];

/**
 * Return only the tools permitted for the current user's role.
 */
function getToolsForUser(user) {
  if (!user) {
    return [shortenUrlTool, askUrlInfoTool];
  }
  if (user.role === "ADMIN") {
    return ALL_TOOLS;
  }
  return [
    shortenUrlTool,
    askUrlInfoTool,
    getUserStatsTool,
    getTopUrlsTool,
    getUrlAnalyticsTool,
    deleteUrlTool,
  ];
}

module.exports = {
  ALL_TOOLS,
  getToolsForUser,
};
