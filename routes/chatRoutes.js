const router = require("express").Router();
const { optionalAuthMiddleware } = require("../middleware/authMiddleware");
const { chatWithBot } = require("../controller/chatController");

/**
 * @swagger
 * /api/chat:
 *   post:
 *     summary: Interact with the AI Chatbot
 *     tags: [Chatbot]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - message
 *             properties:
 *               message:
 *                 type: string
 *                 example: "How many URLs have I shortened?"
 *     responses:
 *       200:
 *         description: AI Response
 */
router.post("/", optionalAuthMiddleware, chatWithBot);

module.exports = router;
