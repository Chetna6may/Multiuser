import express from "express";
import { requireAuth } from "../middleware/auth.js";
import { db } from "../db.js";
import { summarizeText, fixGrammarText } from "../services/ai.js";

const router = express.Router();
router.use(requireAuth);

function hasAccess(doc, userId) {
  return doc.ownerId === userId || doc.collaborators.some((c) => c.userId === userId);
}

// The client sends the live text straight from its Y.Text (not the debounced
// `content` mirror on disk) so AI acts on exactly what's on screen. docId is
// still required so we can enforce the same access control as everything else.
async function withAccessibleDoc(req, res, next) {
  await db.read();
  const doc = db.data.documents.find((d) => d.id === req.params.docId);
  if (!doc) return res.status(404).json({ error: "Document not found" });
  if (!hasAccess(doc, req.user.id)) return res.status(403).json({ error: "Access denied" });
  const text = String(req.body?.text ?? "");
  if (!text.trim()) return res.status(400).json({ error: "Document is empty" });
  req.docText = text;
  next();
}

router.post("/:docId/summarize", withAccessibleDoc, async (req, res) => {
  try {
    const summary = await summarizeText(req.docText);
    res.json({ summary });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

router.post("/:docId/grammar", withAccessibleDoc, async (req, res) => {
  try {
    const corrected = await fixGrammarText(req.docText);
    res.json({ corrected });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

export default router;
