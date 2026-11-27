// Turns a Quill Delta's `ops` array into a flat list of block-level
// paragraphs, each with its inline runs. Pure JS, no DOM/Node dependency —
// imported both server-side (routes/export.js, for DOCX) and bundled into
// the client (build-src/collab-entry.js, for PDF), so both export formats
// parse the same document the same way.
//
// Quill convention: inline attributes (bold/italic/...) live on the op that
// contains the actual text; block-level attributes (header/list/blockquote/
// code-block) live on whichever op's insert ends a line with "\n" — that
// op's OWN text (if any) still gets its inline attributes applied normally.
export function deltaToBlocks(ops) {
  const blocks = [];
  let currentRuns = [];

  function blockTypeFor(attrs) {
    if (attrs.header) return { type: "header", level: attrs.header };
    if (attrs.blockquote) return { type: "blockquote" };
    if (attrs["code-block"]) return { type: "code-block" };
    if (attrs.list) return { type: "list-item", listType: attrs.list };
    return { type: "paragraph" };
  }

  function flushLine(attrs) {
    blocks.push({ ...blockTypeFor(attrs), runs: currentRuns });
    currentRuns = [];
  }

  for (const op of Array.isArray(ops) ? ops : []) {
    if (typeof op.insert !== "string") continue; // embeds (images, etc.) aren't exported
    const attrs = op.attributes || {};
    const lines = op.insert.split("\n");
    lines.forEach((text, i) => {
      if (text) {
        currentRuns.push({
          text,
          bold: !!attrs.bold,
          italic: !!attrs.italic,
          underline: !!attrs.underline,
          strike: !!attrs.strike,
          link: attrs.link || null
        });
      }
      if (i < lines.length - 1) flushLine(attrs);
    });
  }
  if (currentRuns.length > 0) flushLine({});
  return blocks;
}
