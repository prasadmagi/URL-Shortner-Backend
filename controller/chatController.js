const crypto = require("crypto");
const { HumanMessage, AIMessage } = require("@langchain/core/messages");
const { chatGraph } = require("../ai/graph");

const chatWithBot = async (req, res) => {
  try {
    const { message, userName, threadId, history = [] } = req.body;
    if (!message) {
      return res.status(400).json({ error: "Message is required" });
    }

    const user = req.user; // Undefined for unauthenticated guests
    const clientIp = req.ip || req.headers["x-forwarded-for"] || "unknown";
    const activeThreadId =
      threadId || (user ? `user_${user.userId}` : `guest_${crypto.randomUUID()}`);

    console.log(`\n[Chatbot] --- New Request (thread: ${activeThreadId}) ---`);
    console.log(`[Chatbot] Message: "${message}"`);
    console.log(`[Chatbot] User Status: ${user ? user.role : "Guest"}`);

    const config = {
      configurable: {
        thread_id: activeThreadId,
        user,
        userName,
        clientIp,
      },
    };

    // If this thread has no checkpointed messages yet and the client sent prior history, seed it
    const existingState = await chatGraph.getState(config);
    const hasExistingMessages = existingState?.values?.messages?.length > 0;

    const inputMessages = [];
    if (!hasExistingMessages && Array.isArray(history) && history.length > 0) {
      for (const msg of history) {
        if (msg.role === "user") {
          inputMessages.push(new HumanMessage(msg.content));
        } else if (msg.role === "assistant" && msg.content) {
          inputMessages.push(new AIMessage(msg.content));
        }
      }
    }
    inputMessages.push(new HumanMessage(message));

    const result = await chatGraph.invoke({ messages: inputMessages }, config);
    const lastMessage = result.messages[result.messages.length - 1];
    const reply =
      typeof lastMessage?.content === "string"
        ? lastMessage.content
        : JSON.stringify(lastMessage?.content || "");

    console.log(`[Chatbot] Response generated via LangGraph.`);
    console.log(`[Chatbot] --- End Request ---\n`);

    return res.json({ reply, threadId: activeThreadId });
  } catch (error) {
    console.error("Chatbot Error:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
};

module.exports = {
  chatWithBot,
};
