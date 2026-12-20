const { ChatGroq } = require("@langchain/groq");

/**
 * Create a ChatGroq instance backed by GROQ_API_KEY.
 * Defaults to openai/gpt-oss-20b (or override via GROQ_MODEL env var).
 */
function createGroqModel() {
  return new ChatGroq({
    apiKey: process.env.GROQ_API_KEY,
    model: process.env.GROQ_MODEL || "openai/gpt-oss-20b",
    temperature: 0.2,
  });
}

module.exports = { createGroqModel };
