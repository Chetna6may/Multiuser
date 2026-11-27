import express from "express";
import { isAiEnabled } from "../services/ai.js";

const router = express.Router();

// Public, unauthenticated: tells the frontend which optional features are
// wired up on this server, so it can hide buttons that can't work rather
// than showing them and failing at click-time.
router.get("/", (req, res) => {
  res.json({
    googleClientId: process.env.GOOGLE_CLIENT_ID || null,
    aiEnabled: isAiEnabled()
  });
});

export default router;
