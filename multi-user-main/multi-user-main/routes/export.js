import express from "express";
import { Document, Packer, Paragraph, TextRun, HeadingLevel } from "docx";
import { db } from "../db.js";
import { requireAuth } from "../middleware/auth.js";
import { deltaToBlocks } from "../deltaToBlocks.js";

// mergeParams: true — mounted at /api/documents/:docId/export.
const router = express.Router({ mergeParams: true });
router.use(requireAuth);

function getRole(doc, userId) {
  if (doc.ownerId === userId) return "owner";
  return doc.collaborators.find((c) => c.userId === userId)?.role || null;
}

const HEADING_LEVELS = { 1: HeadingLevel.HEADING_1, 2: HeadingLevel.HEADING_2, 3: HeadingLevel.HEADING_3 };

// Lists use a plain "1. " / "• " text prefix rather than docx's native
// numbering API — real Word numbering needs an AbstractNumbering config
// wired into the Document up front, which is more ceremony than a one-shot
// export snapshot needs. A plain prefix reads correctly and is far simpler.
function blocksToParagraphs(blocks) {
  let orderedCounter = 0;
  return blocks.map((block) => {
    if (block.type !== "list-item") orderedCounter = 0;

    let prefix = "";
    if (block.type === "list-item") {
      prefix = block.listType === "ordered" ? `${++orderedCounter}. ` : "• ";
    }

    const children = [];
    if (prefix) children.push(new TextRun({ text: prefix }));
    for (const run of block.runs) {
      children.push(
        new TextRun({
          text: run.text,
          bold: run.bold,
          italics: run.italic,
          strike: run.strike,
          underline: run.underline ? {} : undefined,
          font: block.type === "code-block" ? "Courier New" : undefined,
          style: run.link ? "Hyperlink" : undefined
        })
      );
    }
    if (children.length === 0) children.push(new TextRun({ text: "" })); // empty line stays a real paragraph break

    const options = { children };
    if (block.type === "header") options.heading = HEADING_LEVELS[block.level] || HeadingLevel.HEADING_3;
    if (block.type === "blockquote") options.indent = { left: 720 };
    if (block.type === "code-block") options.shading = { fill: "F0F0F0" };

    return new Paragraph(options);
  });
}

router.post("/docx", async (req, res) => {
  await db.read();
  const doc = db.data.documents.find((d) => d.id === req.params.docId);
  if (!doc) return res.status(404).json({ error: "Document not found" });
  if (!getRole(doc, req.user.id)) return res.status(403).json({ error: "Access denied" });

  const delta = req.body?.delta;
  if (!delta?.ops) return res.status(400).json({ error: "delta (Quill Delta with an ops array) is required" });

  try {
    const blocks = deltaToBlocks(delta.ops);
    const file = new Document({
      sections: [{ children: blocksToParagraphs(blocks) }]
    });
    const buffer = await Packer.toBuffer(file);

    const filename = `${doc.title.replace(/[^\w\- ]+/g, "").trim() || "document"}.docx`;
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(buffer);
  } catch (err) {
    console.error("DOCX export failed:", err);
    res.status(500).json({ error: "Failed to generate the document" });
  }
});

export default router;
