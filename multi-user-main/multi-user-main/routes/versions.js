import express from "express";
import { db } from "../db.js";
import { requireAuth } from "../middleware/auth.js";
import { pushVersion } from "../yjsPersistence.js";

// mergeParams: true — mounted at /api/documents/:docId/versions.
const router = express.Router({ mergeParams: true });
router.use(requireAuth);

function getRole(doc, userId) {
  if (doc.ownerId === userId) return "owner";
  return doc.collaborators.find((c) => c.userId === userId)?.role || null;
}
function canEdit(doc, userId) {
  const role = getRole(doc, userId);
  return role === "owner" || role === "editor";
}

function presentSummary(v) {
  const author = v.createdBy ? db.data.users.find((u) => u.id === v.createdBy) : null;
  return {
    id: v.id,
    docId: v.docId,
    label: v.label,
    createdAt: v.createdAt,
    createdByName: author?.username || null, // null = auto-saved, not a manual checkpoint
    wordCount: v.content.trim() ? v.content.trim().split(/\s+/).length : 0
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
  const versions = db.data.versions
    .filter((v) => v.docId === req.params.docId)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  res.json(versions.map(presentSummary));
});

// Full content of one version — used both to preview it and, client-side,
// to restore it (diff-applied onto the live Y.Text; see public/app.js).
router.get("/:versionId", withDocAccess, async (req, res) => {
  const version = db.data.versions.find((v) => v.id === req.params.versionId && v.docId === req.params.docId);
  if (!version) return res.status(404).json({ error: "Version not found" });
  res.json({ ...presentSummary(version), content: version.content });
});

// Manual checkpoint — bypasses the auto-snapshot throttle in
// yjsPersistence.js. The client sends its current live text (same reasoning
// as the AI routes: more accurate than the debounced `content` mirror).
router.post("/", withDocAccess, async (req, res) => {
  if (!canEdit(req.doc, req.user.id)) {
    return res.status(403).json({ error: "Only the owner or an editor can save a version" });
  }
  const text = String(req.body?.text ?? "");
  if (!text.trim()) return res.status(400).json({ error: "Document is empty" });
  const label = req.body?.label ? String(req.body.label).trim().slice(0, 100) : null;
  await db.read();
  const version = pushVersion(req.params.docId, text, { label, createdBy: req.user.id });
  await db.write();
  res.status(201).json(presentSummary(version));
});

router.delete("/:versionId", withDocAccess, async (req, res) => {
  if (!canEdit(req.doc, req.user.id)) {
    return res.status(403).json({ error: "Only the owner or an editor can delete a version" });
  }
  const idx = db.data.versions.findIndex((v) => v.id === req.params.versionId && v.docId === req.params.docId);
  if (idx === -1) return res.status(404).json({ error: "Version not found" });
  db.data.versions.splice(idx, 1);
  await db.write();
  res.status(204).end();
});

export default router;
