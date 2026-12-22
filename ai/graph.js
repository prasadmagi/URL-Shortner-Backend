const {
  StateGraph,
  MessagesAnnotation,
  MemorySaver,
  START,
  END,
} = require("@langchain/langgraph");
const { ToolNode } = require("@langchain/langgraph/prebuilt");
const { SystemMessage } = require("@langchain/core/messages");
const { createGroqModel } = require("./llm");
const { ALL_TOOLS, getToolsForUser } = require("./tools");

function buildSystemPrompt(user, userName) {
  const status = user
    ? user.role === "ADMIN"
      ? "Logged in as Admin"
      : "Logged in as User"
    : "Not logged in";

  return `You are a helpful AI assistant for a URL Shortener application.
Your goal is to help users manage their URLs.
User Status: ${status}.
User Name: ${userName || (user ? "Unknown" : "Guest")}.

Address the user by their name if you know it, and be friendly!

If a user asks for "help", "suggest help", or asks what you can do, explicitly list out human-readable suggestions of what they can ask you based on their User Status:
- "Shorten this URL for me: [paste your long URL here]"
- "What is my short link [shortCode] about?"
${user ? '- "How many URLs have I shortened so far?"\n- "What are my top most clicked URLs?"\n- "Show analytics for [shortCode]"\n- "Which of my links talks about [topic]?"\n- "Delete my URL [shortCode]"' : '- "Log in or sign up to track your URL stats!"'}
${user && user.role === "ADMIN" ? '- "Give me the total global system stats (users and URLs)"' : ""}
Format the suggestions clearly using bullet points.

When a user asks to shorten a URL, FIRST ask them if they want to optionally add a custom alias or a password to it (tell them it's optional and they can just say 'skip' or 'no'). Do NOT call the shorten_url tool until they answer this question, unless they explicitly provided the alias/password or said 'skip' in their request.

If a user asks to login or sign up, kindly tell them to use the Login/Signup page in the application. Do NOT attempt to collect their passwords.

IMPORTANT: When a tool returns data (like shortUrl, totalUsers, url counts, analytics, or top urls), you MUST explicitly state the actual links, numbers, and data in your final response to the user.

Be concise, friendly, and helpful.`;
}

async function callAgent(state, config) {
  const { user, userName } = config?.configurable || {};
  const model = createGroqModel();
  const allowedTools = getToolsForUser(user);
  const modelWithTools = model.bindTools(allowedTools);

  const systemMessage = new SystemMessage(buildSystemPrompt(user, userName));
  const response = await modelWithTools.invoke([systemMessage, ...state.messages]);

  return { messages: [response] };
}

function shouldContinue(state) {
  const lastMessage = state.messages[state.messages.length - 1];
  if (lastMessage?.tool_calls && lastMessage.tool_calls.length > 0) {
    return "tools";
  }
  return END;
}

const toolNode = new ToolNode(ALL_TOOLS);
const checkpointer = new MemorySaver();

const workflow = new StateGraph(MessagesAnnotation)
  .addNode("agent", callAgent)
  .addNode("tools", toolNode)
  .addEdge(START, "agent")
  .addConditionalEdges("agent", shouldContinue, ["tools", END])
  .addEdge("tools", "agent");

const chatGraph = workflow.compile({ checkpointer });

module.exports = { chatGraph };
