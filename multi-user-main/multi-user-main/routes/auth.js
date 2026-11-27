import express from "express";
import bcrypt from "bcryptjs";
import { OAuth2Client } from "google-auth-library";
import { db } from "../db.js";
import { signToken } from "../middleware/auth.js";

const router = express.Router();
const googleClient = process.env.GOOGLE_CLIENT_ID ? new OAuth2Client(process.env.GOOGLE_CLIENT_ID) : null;

router.post("/register", async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || typeof username !== "string" || !username.trim()) {
    return res.status(400).json({ error: "username is required" });
  }
  if (!password || password.length < 6) {
    return res.status(400).json({ error: "password must be at least 6 characters" });
  }

  await db.read();
  const exists = db.data.users.some(
    (u) => u.username.toLowerCase() === username.trim().toLowerCase()
  );
  if (exists) return res.status(409).json({ error: "username already taken" });

  const user = {
    id: Date.now().toString(),
    username: username.trim(),
    passwordHash: await bcrypt.hash(password, 10),
    createdAt: new Date().toISOString()
  };
  db.data.users.push(user);
  await db.write();

  const token = signToken(user);
  res.status(201).json({ token, user: { id: user.id, username: user.username } });
});

router.post("/login", async (req, res) => {
  const { username, password } = req.body || {};
  await db.read();
  const user = db.data.users.find(
    (u) => u.username.toLowerCase() === String(username || "").toLowerCase()
  );
  // Google-only accounts have no passwordHash — bcrypt.compare needs a
  // string, so short-circuit rather than pass it null.
  const ok = user?.passwordHash && (await bcrypt.compare(String(password || ""), user.passwordHash));
  if (!ok) return res.status(401).json({ error: "invalid username or password" });

  const token = signToken(user);
  res.json({ token, user: { id: user.id, username: user.username, avatarUrl: user.avatarUrl || null } });
});

// Frontend sends the ID token Google's Identity Services library hands it
// after the user picks an account. We verify it server-side (never trust a
// client-asserted identity) and mint our own JWT the same as a normal login.
router.post("/google", async (req, res) => {
  if (!googleClient) {
    return res.status(501).json({ error: "Google sign-in is not configured on this server" });
  }
  const { credential } = req.body || {};
  if (!credential) return res.status(400).json({ error: "Missing Google credential" });

  let payload;
  try {
    const ticket = await googleClient.verifyIdToken({
      idToken: credential,
      audience: process.env.GOOGLE_CLIENT_ID
    });
    payload = ticket.getPayload();
  } catch {
    return res.status(401).json({ error: "Invalid Google credential" });
  }

  await db.read();
  let user = db.data.users.find((u) => u.googleId === payload.sub);
  if (!user) {
    const base = (payload.name || payload.email.split("@")[0]).trim() || "user";
    let username = base;
    let suffix = 1;
    while (db.data.users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
      username = `${base}${suffix++}`;
    }
    user = {
      id: Date.now().toString(),
      username,
      passwordHash: null,
      googleId: payload.sub,
      email: payload.email,
      avatarUrl: payload.picture || null,
      createdAt: new Date().toISOString()
    };
    db.data.users.push(user);
    await db.write();
  }

  const token = signToken(user);
  res.json({ token, user: { id: user.id, username: user.username, avatarUrl: user.avatarUrl || null } });
});

export default router;
