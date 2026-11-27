import express from "express";
import { db } from "../db.js";
import { requireAuth } from "../middleware/auth.js";
import { dropLiveDoc, disconnectUserFromDoc } from "../yjsPersistence.js";

const router = express.Router();
router.use(requireAuth);

const ROLES = ["editor", "viewer"];

// "owner" | "editor" | "viewer" | null (no access at all)
function getRole(doc, userId) {
  if (doc.ownerId === userId) return "owner";
  const entry = doc.collaborators.find((c) => c.userId === userId);
  return entry ? entry.role : null;
}

function hasAccess(doc, userId) {
  return getRole(doc, userId) !== null;
}

// Never send the raw Yjs binary snapshot over the wire, and resolve
// owner/collaborator ids to usernames so the UI has something to show.
function present(doc) {
  const { yjsState, ...rest } = doc;
  const owner = db.data.users.find((u) => u.id === doc.ownerId);
  return {
    ...rest,
    ownerName: owner?.username || null,
    collaboratorDetails: doc.collaborators
      .map((c) => {
        const user = db.data.users.find((u) => u.id === c.userId);
        return user ? { id: user.id, username: user.username, role: c.role } : null;
      })
      .filter(Boolean)
  };
}

router.get("/", async (req, res) => {
  await db.read();
  res.json(
    db.data.documents
      .filter((d) => hasAccess(d, req.user.id))
      .map((d) => ({ ...present(d), myRole: getRole(d, req.user.id) }))
  );
});

router.post("/", async (req, res) => {
  const { title } = req.body || {};
  if (!title || !String(title).trim()) {
    return res.status(400).json({ error: "title is required" });
  }
  const now = new Date().toISOString();
  const newDoc = {
    id: Date.now().toString(),
    title: String(title).trim(),
    content: "",
    ownerId: req.user.id,
    collaborators: [],
    createdAt: now,
    updatedAt: now
  };
  db.data.documents.push(newDoc);
  await db.write();
  res.status(201).json({ ...present(newDoc), myRole: "owner" });
});

router.get("/:id", async (req, res) => {
  await db.read();
  const doc = db.data.documents.find((d) => d.id === req.params.id);
  if (!doc) return res.status(404).json({ error: "Document not found" });
  const myRole = getRole(doc, req.user.id);
  if (!myRole) return res.status(403).json({ error: "Access denied" });
  res.json({ ...present(doc), myRole });
});

router.patch("/:id", async (req, res) => {
  await db.read();
  const doc = db.data.documents.find((d) => d.id === req.params.id);
  if (!doc) return res.status(404).json({ error: "Document not found" });
  if (doc.ownerId !== req.user.id) {
    return res.status(403).json({ error: "Only the owner can rename this document" });
  }
  const { title } = req.body || {};
  if (title && String(title).trim()) doc.title = String(title).trim();
  doc.updatedAt = new Date().toISOString();
  await db.write();
  res.json({ ...present(doc), myRole: "owner" });
});

router.delete("/:id", async (req, res) => {
  await db.read();
  const idx = db.data.documents.findIndex((d) => d.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: "Document not found" });
  if (db.data.documents[idx].ownerId !== req.user.id) {
    return res.status(403).json({ error: "Only the owner can delete this document" });
  }
  db.data.documents.splice(idx, 1);
  db.data.tasks = db.data.tasks.filter((t) => t.docId !== req.params.id);
  db.data.versions = db.data.versions.filter((v) => v.docId !== req.params.id);
  db.data.comments = db.data.comments.filter((c) => c.docId !== req.params.id);
  await db.write();
  dropLiveDoc(req.params.id);
  res.status(204).end();
});

// Grant a collaborator access by username, as either an editor or a
// view-only viewer (owner only).
router.post("/:id/share", async (req, res) => {
  await db.read();
  const doc = db.data.documents.find((d) => d.id === req.params.id);
  if (!doc) return res.status(404).json({ error: "Document not found" });
  if (doc.ownerId !== req.user.id) {
    return res.status(403).json({ error: "Only the owner can share this document" });
  }
  const { username, role = "editor" } = req.body || {};
  if (!ROLES.includes(role)) {
    return res.status(400).json({ error: `role must be one of: ${ROLES.join(", ")}` });
  }
  const target = db.data.users.find(
    (u) => u.username.toLowerCase() === String(username || "").toLowerCase()
  );
  if (!target) return res.status(404).json({ error: "User not found" });
  if (target.id === doc.ownerId) {
    return res.status(400).json({ error: "User already owns this document" });
  }
  const existing = doc.collaborators.find((c) => c.userId === target.id);
  if (existing) existing.role = role;
  else doc.collaborators.push({ userId: target.id, role });
  await db.write();
  disconnectUserFromDoc(doc.id, target.id); // so a role change takes effect on their next (auto) reconnect
  res.json({ ...present(doc), myRole: "owner" });
});

// Change an existing collaborator's role (owner only).
router.patch("/:id/share/:userId", async (req, res) => {
  await db.read();
  const doc = db.data.documents.find((d) => d.id === req.params.id);
  if (!doc) return res.status(404).json({ error: "Document not found" });
  if (doc.ownerId !== req.user.id) {
    return res.status(403).json({ error: "Only the owner can modify sharing" });
  }
  const { role } = req.body || {};
  if (!ROLES.includes(role)) {
    return res.status(400).json({ error: `role must be one of: ${ROLES.join(", ")}` });
  }
  const entry = doc.collaborators.find((c) => c.userId === req.params.userId);
  if (!entry) return res.status(404).json({ error: "That user isn't a collaborator on this document" });
  entry.role = role;
  await db.write();
  disconnectUserFromDoc(doc.id, req.params.userId);
  res.json({ ...present(doc), myRole: "owner" });
});

router.delete("/:id/share/:userId", async (req, res) => {
  await db.read();
  const doc = db.data.documents.find((d) => d.id === req.params.id);
  if (!doc) return res.status(404).json({ error: "Document not found" });
  if (doc.ownerId !== req.user.id) {
    return res.status(403).json({ error: "Only the owner can modify sharing" });
  }
  doc.collaborators = doc.collaborators.filter((c) => c.userId !== req.params.userId);
  // Unassign any tasks that pointed at the collaborator being removed —
  // otherwise a task keeps "assigned to" someone who can no longer see the doc.
  for (const task of db.data.tasks) {
    if (task.docId === doc.id && task.assigneeId === req.params.userId) task.assigneeId = null;
  }
  await db.write();
  disconnectUserFromDoc(doc.id, req.params.userId); // revoked — kick them off the live doc now, not just REST access
  res.json({ ...present(doc), myRole: "owner" });
});

export default router;
