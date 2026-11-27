import express from "express";
import { db } from "../db.js";
import { requireAuth } from "../middleware/auth.js";

// mergeParams: true — mounted at /api/documents/:docId/insights.
const router = express.Router({ mergeParams: true });
router.use(requireAuth);

function getRole(doc, userId) {
  if (doc.ownerId === userId) return "owner";
  return doc.collaborators.find((c) => c.userId === userId)?.role || null;
}

router.get("/", async (req, res) => {
  await db.read();
  const doc = db.data.documents.find((d) => d.id === req.params.docId);
  if (!doc) return res.status(404).json({ error: "Document not found" });
  if (!getRole(doc, req.user.id)) return res.status(403).json({ error: "Access denied" });

  const wordCount = (doc.content || "").trim().split(/\s+/).filter(Boolean).length;
  const docTasks = db.data.tasks.filter((t) => t.docId === doc.id);

  const contributions = doc.contributions || {};
  const totalCharsAdded = Object.values(contributions).reduce((sum, c) => sum + c.charsAdded, 0);
  const contributors = Object.entries(contributions)
    .map(([userId, c]) => {
      const user = db.data.users.find((u) => u.id === userId);
      return {
        userId,
        username: user?.username || "unknown",
        editCount: c.editCount,
        charsAdded: c.charsAdded,
        percentage: totalCharsAdded > 0 ? Math.round((c.charsAdded / totalCharsAdded) * 100) : 0
      };
    })
    .filter((c) => c.editCount > 0)
    .sort((a, b) => b.charsAdded - a.charsAdded);

  res.json({
    totalWords: wordCount,
    collaboratorCount: doc.collaborators.length + 1, // + owner
    totalTasks: docTasks.length,
    openTasks: docTasks.filter((t) => t.status !== "done").length,
    lastUpdated: doc.updatedAt,
    contributors
  });
});

export default router;
