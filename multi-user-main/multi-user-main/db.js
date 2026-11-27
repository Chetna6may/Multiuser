import { Low } from "lowdb";
import { JSONFile } from "lowdb/node";

// Single shared lowdb instance. Previously each file (routes/documents.js,
// sockets/docSocket.js) opened its own Low() pointed at the same db.json,
// which meant two independent in-memory copies could silently clobber each
// other's writes. Importing this module everywhere avoids that.
//
// DB_PATH lets a deployment point this at a mounted persistent disk (e.g.
// Render: set DB_PATH=/data/db.json and attach a Disk at /data) — without
// it, this file lives on the app's local filesystem, which most hosting
// platforms wipe on every restart/redeploy. See README.md's Deployment
// section.
const dbPath = process.env.DB_PATH || "db.json";
const adapter = new JSONFile(dbPath);
const defaultData = { documents: [], users: [], tasks: [], versions: [], comments: [] };

export const db = new Low(adapter, defaultData);

await db.read();
db.data ||= defaultData;

// This flag isn't just for the per-document loop below — every `db.read()`
// call anywhere in the app re-parses db.json from disk, discarding whatever
// in-memory-only patching happened here. If a top-level key is missing from
// the file itself, it comes back undefined again the very next read unless
// we actually persist the fix now (see `if (migrated) await db.write()`).
let migrated = false;
for (const key of ["documents", "users", "tasks", "versions", "comments"]) {
  if (!Array.isArray(db.data[key])) {
    db.data[key] = [];
    migrated = true;
  }
}

// Migrate any pre-auth documents (no ownerId/collaborators) so old rows
// don't crash the new access-control checks. They become unowned/orphaned
// until manually reassigned.
for (const doc of db.data.documents) {
  if (doc.ownerId === undefined) {
    doc.ownerId = null;
    migrated = true;
  }
  if (!Array.isArray(doc.collaborators)) {
    doc.collaborators = [];
    migrated = true;
  }
  // collaborators used to be a flat array of user ids (implicitly full edit
  // access). Upgrade each entry to {userId, role}, preserving that everyone
  // already shared could edit, so existing shares don't silently downgrade.
  doc.collaborators = doc.collaborators.map((c) => {
    if (typeof c === "string") {
      migrated = true;
      return { userId: c, role: "editor" };
    }
    return c;
  });
  if (!doc.createdAt) {
    doc.createdAt = new Date().toISOString();
    migrated = true;
  }
  if (!doc.updatedAt) {
    doc.updatedAt = doc.createdAt;
    migrated = true;
  }
}
if (migrated) await db.write();
