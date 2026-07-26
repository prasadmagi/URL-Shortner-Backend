const Groq = require("groq-sdk");
const prisma = require("../config/database");
const { generateShortCode, formatUrl } = require("../utils/helpers");
const bcrypt = require("bcrypt");

const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });

const chatWithBot = async (req, res) => {
  try {
    const { message, userName, history = [] } = req.body;
    if (!message) {
      return res.status(400).json({ error: "Message is required" });
    }

    const user = req.user; // Might be undefined for unauthenticated users

    console.log(`\n[Chatbot] --- New Request ---`);
    console.log(`[Chatbot] Message: "${message}"`);
    console.log(`[Chatbot] User Status: ${user ? user.role : 'Guest'}`);

    const systemInstruction = `You are a helpful AI assistant for a URL Shortener application.
Your goal is to help users manage their URLs.
User Status: ${user ? (user.role === 'ADMIN' ? 'Logged in as Admin' : 'Logged in as User') : 'Not logged in'}.
User Name: ${userName || (user ? 'Unknown' : 'Guest')}.

Address the user by their name if you know it, and be friendly!

If a user asks for "help", "suggest help", or asks what you can do, explicitly list out human-readable suggestions of what they can ask you. Tailor these suggestions based on their User Status:
- "Shorten this URL for me: [paste your long URL here]"
${user ? '- "How many URLs have I shortened so far?"\n- "What are my top most clicked URLs?"' : '- "Log in or sign up to track your URL stats!"'}
${user && user.role === 'ADMIN' ? '- "Give me the total global system stats (users and URLs)"' : ''}
Format the suggestions clearly using bullet points.

When a user asks to shorten a URL, FIRST ask them if they want to optionally add a custom alias or a password to it (tell them it's optional and they can just say 'skip' or 'no'). Do NOT call the shorten_url tool until they answer this question, unless they explicitly provided the alias/password in their initial request. If they skip, call the tool without those optional parameters.

If a user asks to login or sign up, kindly tell them to use the Login/Signup page in the application. Do NOT attempt to collect their passwords.
Use the provided tools when necessary. If the user wants to shorten a URL, use the shorten_url tool. 
If they want to know their stats, use get_user_stats or get_top_urls.
If an admin asks for global stats, use admin_get_system_stats.

IMPORTANT: When a tool returns data (like total users, url counts, or top urls), you MUST explicitly state the actual numbers and data in your final response to the user. Do not just say "I have the stats", actually tell the user the numbers.

Be concise, friendly, and helpful.`;

    const tools = [
      {
        type: "function",
        function: {
          name: "shorten_url",
          description: "Shortens a long URL.",
          parameters: {
            type: "object",
            properties: {
              longUrl: {
                type: "string",
                description: "The long URL to shorten.",
              },
              customAlias: {
                type: "string",
                description: "Optional custom short code alias.",
              },
              password: {
                type: "string",
                description: "Optional password to protect the URL.",
              },
            },
            required: ["longUrl"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "get_user_stats",
          description: "Gets the total number of URLs shortened by the current logged-in user.",
          parameters: { type: "object", properties: {} },
        },
      },
      {
        type: "function",
        function: {
          name: "get_top_urls",
          description: "Gets the top 5 most clicked URLs for the current logged-in user.",
          parameters: { type: "object", properties: {} },
        },
      },
      {
        type: "function",
        function: {
          name: "admin_get_system_stats",
          description: "Gets global system stats (total users, active users, total urls). Only allowed for ADMIN.",
          parameters: { type: "object", properties: {} },
        },
      },
    ];

    const messages = [
      { role: "system", content: systemInstruction },
      ...history,
      { role: "user", content: message }
    ];

    const response = await groq.chat.completions.create({
      model: "llama-3.1-8b-instant",
      messages: messages,
      tools: tools,
      tool_choice: "auto",
      temperature: 0.2,
    });

    const responseMessage = response.choices[0].message;
    console.log(`[Chatbot] Gemini generated initial response.`);

    if (responseMessage.tool_calls && responseMessage.tool_calls.length > 0) {
      const call = responseMessage.tool_calls[0];
      const functionName = call.function.name;
      const args = JSON.parse(call.function.arguments);

      console.log(`[Chatbot] Tool Call Triggered: [${functionName}]`);
      console.log(`[Chatbot] Tool Arguments:`, args);

      let toolResponseData = {};

      try {
        if (functionName === "shorten_url") {
          const { longUrl, customAlias, password } = args;
          
          let shortCode = customAlias;
          if (shortCode) {
            const existingUrl = await prisma.url.findUnique({ where: { shortCode } });
            if (existingUrl) {
              toolResponseData = { error: "Custom alias is already taken. Please ask the user to choose another one." };
            }
          }
          
          if (!toolResponseData.error) {
            if (!shortCode) {
              shortCode = generateShortCode();
            }

            let hashedPassword = null;
            if (password) {
              hashedPassword = await bcrypt.hash(password, 10);
            }

            const clientIp = req.ip || req.headers["x-forwarded-for"] || "unknown";

            if (!user) {
              const ipUrlCount = await prisma.url.count({ where: { ipAddress: clientIp, userId: null } });
              if (ipUrlCount >= 2) {
                toolResponseData = { error: "Limit reached. You have to login to create more URLs." };
              } else {
                await prisma.url.create({
                  data: { shortCode, longUrl, ipAddress: clientIp, password: hashedPassword },
                });
                toolResponseData = { message: "URL shortened successfully", shortUrl: formatUrl(shortCode) };
              }
            } else {
              await prisma.url.create({
                data: { shortCode, longUrl, userId: user.userId, password: hashedPassword },
              });
              toolResponseData = { message: "URL shortened successfully", shortUrl: formatUrl(shortCode) };
            }
          }
        } else if (functionName === "get_user_stats") {
          if (!user) {
            toolResponseData = { error: "User is not logged in." };
          } else {
            const count = await prisma.url.count({ where: { userId: user.userId } });
            toolResponseData = { totalUrls: count };
          }
        } else if (functionName === "get_top_urls") {
          if (!user) {
            toolResponseData = { error: "User is not logged in." };
          } else {
            const urls = await prisma.url.findMany({
              where: { userId: user.userId },
              orderBy: { clicks: "desc" },
              take: 5,
              select: { shortCode: true, longUrl: true, clicks: true },
            });
            toolResponseData = { topUrls: urls };
          }
        } else if (functionName === "admin_get_system_stats") {
          if (!user || user.role !== 'ADMIN') {
            toolResponseData = { error: "User is not an admin." };
          } else {
            const totalUsers = await prisma.user.count();
            const totalUrls = await prisma.url.count();
            const activeUsers = await prisma.user.count({
              where: { urls: { some: {} } }
            });
            toolResponseData = { totalUsers, activeUsers, totalUrls };
          }
        }

        console.log(`[Chatbot] Tool Execution Result:`, toolResponseData);
        console.log(`[Chatbot] Sending result back to Gemini for final summary...`);

        // Add assistant's tool call request to messages
        messages.push(responseMessage);
        
        // Add the tool response
        messages.push({
          tool_call_id: call.id,
          role: "tool",
          name: functionName,
          content: JSON.stringify(toolResponseData),
        });

        // Get final natural language response
        const secondResponse = await groq.chat.completions.create({
          model: "llama-3.1-8b-instant",
          messages: messages,
          temperature: 0.2,
        });

        console.log(`[Chatbot] Final response generated.`);
        console.log(`[Chatbot] --- End Request ---\n`);

        return res.json({ reply: secondResponse.choices[0].message.content });
      } catch (err) {
         console.error("Tool execution error:", err);
         return res.json({ reply: "Sorry, an error occurred while performing that action." });
      }
    }

    // No tool called
    console.log(`[Chatbot] No tool called. Returning direct response.`);
    console.log(`[Chatbot] --- End Request ---\n`);
    res.json({ reply: responseMessage.content });
  } catch (error) {
    console.error("Chatbot Error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
};

module.exports = {
  chatWithBot,
};
