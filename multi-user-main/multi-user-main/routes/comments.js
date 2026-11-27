import express from "express";
import { db } from "../db.js";
import { requireAuth } from "../middleware/auth.js";

// mergeParams: true — mounted at /api/documents/:docId/comments.
const router = express.Router({ mergeParams: true });
router.use(requireAuth);

function getRole(doc, userId) {
  if (doc.ownerId === userId) return "owner";
  return doc.collaborators.find((c) => c.userId === userId)?.role || null;
}

// Comments don't touch the document body, so unlike tasks/versions they're
// not gated to editors — a viewer can leave and reply to comments the same
// way Google Docs' "Commenter" role works, without us needing a whole
// separate role for it.
function usernameOf(userId) {
  return db.data.users.find((u) => u.id === userId)?.username || null;
}

// Resolves @username mentions against people who actually have access to
// this document (owner + collaborators) — a mention of someone unrelated to
// the doc is just literal text, not a real mention.
function resolveMentions(text, doc) {
  const candidateIds = [doc.ownerId, ...doc.collaborators.map((c) => c.userId)];
  const candidates = candidateIds
    .map((id) => ({ id, username: usernameOf(id) }))
    .filter((c) => c.username);
  const found = new Set();
  const mentionPattern = /@(\w+)/g;
  let match;
  while ((match = mentionPattern.exec(text))) {
    const hit = candidates.find((c) => c.username.toLowerCase() === match[1].toLowerCase());
    if (hit) found.add(hit.id);
  }
  return [...found];
}

function presentReply(reply) {
  return { ...reply, authorName: usernameOf(reply.authorId) };
}

function presentThread(thread) {
  return {
    ...thread,
    authorName: usernameOf(thread.authorId),
    mentionNames: thread.mentions.map(usernameOf).filter(Boolean),
    replies: thread.replies.map(presentReply)
  };
}

async function withDocAccess(req, res, next) {
  await db.read();
  const doc = db.data.documents.find((d) => d.id === req.params.docId);
  if (!doc) return res.status(404).json({ error: "Document not found" });
  if (!getRole(doc, req.user.id)) return res.status(403).json({ error: "Access denied" });
  req.doc = doc;
  next();
}

router.get("/", withDocAccess, async (req, res) => {
  const threads = db.data.comments
    .filter((c) => c.docId === req.params.docId)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  res.json(threads.map(presentThread));
});

// anchorStart/anchorEnd are Yjs relative positions (Y.relativePositionToJSON
// output) — opaque to the server, resolved back to a live text range only
// client-side (public/app.js), where a real Y.Doc is available. Storing
// them as relative rather than plain character offsets is what lets a
// comment stay attached to "this sentence" even after edits earlier in the
// document shift everything after them.
router.post("/", withDocAccess, async (req, res) => {
  const { text, anchorStart, anchorEnd, quotedText } = req.body || {};
  if (!text || !String(text).trim()) return res.status(400).json({ error: "text is required" });
  if (!anchorStart || !anchorEnd) return res.status(400).json({ error: "anchorStart and anchorEnd are required" });

  const now = new Date().toISOString();
  const thread = {
    id: Date.now().toString(),
    docId: req.params.docId,
    authorId: req.user.id,
    anchorStart,
    anchorEnd,
    quotedText: String(quotedText || "").slice(0, 300),
    text: String(text).trim(),
    mentions: resolveMentions(text, req.doc),
    resolved: false,
    createdAt: now,
    updatedAt: now,
    replies: []
  };
  db.data.comments.push(thread);
  await db.write();
  res.status(201).json(presentThread(thread));
});

router.post("/:threadId/replies", withDocAccess, async (req, res) => {
  const thread = db.data.comments.find((c) => c.id === req.params.threadId && c.docId === req.params.docId);
  if (!thread) return res.status(404).json({ error: "Thread not found" });
  const text = String(req.body?.text || "").trim();
  if (!text) return res.status(400).json({ error: "text is required" });

  const reply = {
    id: `${Date.now()}${Math.random().toString(36).slice(2, 6)}`,
    authorId: req.user.id,
    text,
    mentions: resolveMentions(text, req.doc),
    createdAt: new Date().toISOString()
  };
  thread.replies.push(reply);
  thread.updatedAt = reply.createdAt;
  await db.write();
  res.status(201).json(presentThread(thread));
});

router.patch("/:threadId", withDocAccess, async (req, res) => {
  const thread = db.data.comments.find((c) => c.id === req.params.threadId && c.docId === req.params.docId);
  if (!thread) return res.status(404).json({ error: "Thread not found" });
  if (typeof req.body?.resolved === "boolean") thread.resolved = req.body.resolved;
  thread.updatedAt = new Date().toISOString();
  await db.write();
  res.json(presentThread(thread));
});

router.delete("/:threadId", withDocAccess, async (req, res) => {
  const idx = db.data.comments.findIndex((c) => c.id === req.params.threadId && c.docId === req.params.docId);
  if (idx === -1) return res.status(404).json({ error: "Thread not found" });
  const thread = db.data.comments[idx];
  if (thread.authorId !== req.user.id && req.doc.ownerId !== req.user.id) {
    return res.status(403).json({ error: "Only the thread's author or the document owner can delete it" });
  }
  db.data.comments.splice(idx, 1);
  await db.write();
  res.status(204).end();
});

export default router;
