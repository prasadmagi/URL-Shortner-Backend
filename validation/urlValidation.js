const { z } = require("zod");

const createUrlSchema = z.object({
  longUrl: z.string().url("Invalid URL format"),
  password: z.string().optional(),
  customAlias: z.string().min(3, "Custom alias must be at least 3 characters").max(20, "Custom alias cannot exceed 20 characters").regex(/^[a-zA-Z0-9_-]+$/, "Custom alias can only contain letters, numbers, hyphens, and underscores").optional(),
});

const shortCodeSchema = z.object({
  shortCode: z.string().min(1, "Short code is required"),
});

module.exports = { createUrlSchema, shortCodeSchema };
