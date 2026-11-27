import express from "express";
import { db } from "../db.js";
import { requireAuth } from "../middleware/auth.js";

// mergeParams: true — this router is mounted at /api/documents/:docId/tasks,
// and needs req.params.docId from the parent mount.
const router = express.Router({ mergeParams: true });
router.use(requireAuth);

const PRIORITIES = ["low", "medium", "high"];
const STATUSES = ["todo", "in_progress", "done"];

function getRole(doc, userId) {
  if (doc.ownerId === userId) return "owner";
  return doc.collaborators.find((c) => c.userId === userId)?.role || null;
}
function canEdit(doc, userId) {
  const role = getRole(doc, userId);
  return role === "owner" || role === "editor";
}
function isValidAssignee(doc, userId) {
  return doc.ownerId === userId || doc.collaborators.some((c) => c.userId === userId);
}

function present(task) {
  const assignee = task.assigneeId ? db.data.users.find((u) => u.id === task.assigneeId) : null;
  const creator = db.data.users.find((u) => u.id === task.createdBy);
  return { ...task, assigneeName: assignee?.username || null, createdByName: creator?.username || null };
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
  const tasks = db.data.tasks.filter((t) => t.docId === req.params.docId);
  res.json(tasks.map(present));
});

router.post("/", withDocAccess, async (req, res) => {
  if (!canEdit(req.doc, req.user.id)) {
    return res.status(403).json({ error: "Only the owner or an editor can create tasks" });
  }
  const { text, assigneeId, dueDate, priority = "medium" } = req.body || {};
  if (!text || !String(text).trim()) return res.status(400).json({ error: "text is required" });
  if (!PRIORITIES.includes(priority)) {
    return res.status(400).json({ error: `priority must be one of: ${PRIORITIES.join(", ")}` });
  }
  if (assigneeId && !isValidAssignee(req.doc, assigneeId)) {
    return res.status(400).json({ error: "assignee must be the owner or a collaborator on this document" });
  }
  const now = new Date().toISOString();
  const task = {
    id: Date.now().toString(),
    docId: req.params.docId,
    text: String(text).trim(),
    assigneeId: assigneeId || null,
    dueDate: dueDate || null,
    priority,
    status: "todo",
    createdBy: req.user.id,
    createdAt: now,
    updatedAt: now
  };
  db.data.tasks.push(task);
  await db.write();
  res.status(201).json(present(task));
});

router.patch("/:taskId", withDocAccess, async (req, res) => {
  if (!canEdit(req.doc, req.user.id)) {
    return res.status(403).json({ error: "Only the owner or an editor can update tasks" });
  }
  const task = db.data.tasks.find((t) => t.id === req.params.taskId && t.docId === req.params.docId);
  if (!task) return res.status(404).json({ error: "Task not found" });

  const { text, assigneeId, dueDate, priority, status } = req.body || {};
  if (text !== undefined) {
    if (!String(text).trim()) return res.status(400).json({ error: "text can't be empty" });
    task.text = String(text).trim();
  }
  if (assigneeId !== undefined) {
    if (assigneeId && !isValidAssignee(req.doc, assigneeId)) {
      return res.status(400).json({ error: "assignee must be the owner or a collaborator on this document" });
    }
    task.assigneeId = assigneeId || null;
  }
  if (dueDate !== undefined) task.dueDate = dueDate || null;
  if (priority !== undefined) {
    if (!PRIORITIES.includes(priority)) {
      return res.status(400).json({ error: `priority must be one of: ${PRIORITIES.join(", ")}` });
    }
    task.priority = priority;
  }
  if (status !== undefined) {
    if (!STATUSES.includes(status)) {
      return res.status(400).json({ error: `status must be one of: ${STATUSES.join(", ")}` });
    }
    task.status = status;
  }
  task.updatedAt = new Date().toISOString();
  await db.write();
  res.json(present(task));
});

router.delete("/:taskId", withDocAccess, async (req, res) => {
  if (!canEdit(req.doc, req.user.id)) {
    return res.status(403).json({ error: "Only the owner or an editor can delete tasks" });
  }
  const idx = db.data.tasks.findIndex((t) => t.id === req.params.taskId && t.docId === req.params.docId);
  if (idx === -1) return res.status(404).json({ error: "Task not found" });
  db.data.tasks.splice(idx, 1);
  await db.write();
  res.status(204).end();
});

export default router;
