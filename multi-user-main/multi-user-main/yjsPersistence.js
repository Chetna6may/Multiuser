import { createRequire } from "module";
import { setPersistence, docs } from "y-websocket/bin/utils";
import debounce from "lodash.debounce";
import { db } from "./db.js";

// yjs ships separate ESM (import) and CJS (require) builds. y-websocket's
// utils.cjs loads yjs via require(), so the Y.Doc instances it hands us come
// from that CJS build. If we `import * as Y from "yjs"` here we'd get the
// ESM build instead — a second, distinct module instance — and Yjs's own
// instanceof-style internal checks break across the two copies. Loading via
// require() here keeps everyone on the same instance.
const require = createRequire(import.meta.url);
const Y = require("yjs");
const decoding = require("lib0/decoding");

const MESSAGE_SYNC = 0; // y-websocket's outer message type for the sync protocol
const SYNC_UPDATE = 2;  // y-protocols/sync's inner "this is a content change" type

// True only for a message that would actually mutate the document (a sync
// "update" payload). Sync-step1/2 (initial handshake) and awareness
// (presence/cursor) messages return false and are always let through, since
// blocking those would break a viewer's ability to see the doc at all.
function isContentUpdateMessage(data) {
  try {
    const decoder = decoding.createDecoder(new Uint8Array(data));
    const outerType = decoding.readVarUint(decoder);
    if (outerType !== MESSAGE_SYNC) return false;
    return decoding.readVarUint(decoder) === SYNC_UPDATE;
  } catch {
    return true; // couldn't parse it — fail closed for a read-only connection
  }
}

// REST-level role checks (routes/documents.js) don't cover the live
// WebSocket channel — a viewer could otherwise still type into the shared
// Y.Doc. This wraps the raw `ws` connection so setupWSConnection sees every
// message except content-changing updates; the viewer still gets the
// initial doc, live remote updates, and presence, just can't write.
export function wrapConnectionForRole(realConn, { userId, readOnly }) {
  realConn.userId = userId; // tags the connection so a later role change can find and close it
  if (!readOnly) return realConn;

  return {
    userId,
    get binaryType() { return realConn.binaryType; },
    set binaryType(v) { realConn.binaryType = v; },
    get readyState() { return realConn.readyState; },
    send: (...args) => realConn.send(...args),
    close: (...args) => realConn.close(...args),
    ping: (...args) => realConn.ping(...args),
    on(event, cb) {
      if (event !== "message") return realConn.on(event, cb);
      realConn.on("message", (data) => {
        if (!isContentUpdateMessage(data)) cb(data);
      });
    }
  };
}

// Forces a specific user's live connection(s) to a doc to drop, so a role
// change (or removal) takes effect immediately instead of only on their
// next natural reconnect. y-websocket's WebsocketProvider auto-reconnects,
// and the fresh connection is re-evaluated against their current role.
export function disconnectUserFromDoc(docId, userId) {
  const liveDoc = docs.get(docId);
  if (!liveDoc) return;
  liveDoc.conns.forEach((_, conn) => {
    if (conn.userId === userId) conn.close();
  });
}

// Bridges y-websocket's in-memory CRDT docs to our lowdb file, so
// collaborative edits survive a server restart and still show up in the
// plain-text `content` field the REST API/dashboard preview use.

const debouncedSavers = new Map();

// Per-doc, per-user edit counters accumulated between disk flushes. Cleared
// into db.data.documents[i].contributions each time persistNow() runs, so
// this rides the same debounce as the content save rather than hitting disk
// on every keystroke.
const contributionBuffers = new Map(); // docId -> Map<userId, {editCount, charsAdded}>
const lastKnownLength = new Map();     // docId -> text length as of the last update event

function bumpContribution(docId, userId, charsDelta) {
  let docMap = contributionBuffers.get(docId);
  if (!docMap) {
    docMap = new Map();
    contributionBuffers.set(docId, docMap);
  }
  const entry = docMap.get(userId) || { editCount: 0, charsAdded: 0 };
  entry.editCount += 1;
  if (charsDelta > 0) entry.charsAdded += charsDelta; // only count net growth as a "contribution"
  docMap.set(userId, entry);
}

// Version history: rather than snapshotting full Yjs state per version (which
// would roughly double storage per save), each version stores a plain-text
// snapshot. Restoring one is a normal client-side diff-apply onto the live
// Y.Text (public/app.js, the same path AI "Apply to document" uses) — the
// CRDT stays the single source of truth, so a restore merges cleanly with
// anyone else editing at the same time instead of being a destructive
// overwrite that could race the debounced auto-save.
const AUTO_VERSION_INTERVAL_MS = Number(process.env.VERSION_INTERVAL_MS) || 10 * 60 * 1000;

function latestVersion(docId) {
  return db.data.versions
    .filter((v) => v.docId === docId)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))[0];
}

// Exported so routes/versions.js's manual "Save Version" button can push an
// unthrottled checkpoint through the same path. Caller is responsible for
// db.write() — this only mutates the in-memory array.
export function pushVersion(docId, content, { label = null, createdBy = null } = {}) {
  const version = {
    id: `${Date.now()}${Math.random().toString(36).slice(2, 6)}`, // Date.now() alone can collide with a same-tick manual save
    docId,
    content,
    label,
    createdBy,
    createdAt: new Date().toISOString()
  };
  db.data.versions.push(version);
  return version;
}

function maybeAutoSnapshot(docId, content) {
  if (!content.trim()) return; // nothing worth checkpointing
  const last = latestVersion(docId);
  if (last && last.content === content) return; // no actual change since the last snapshot
  if (last && Date.now() - new Date(last.createdAt).getTime() < AUTO_VERSION_INTERVAL_MS) return;
  pushVersion(docId, content);
}

async function persistNow(docName, ydoc) {
  await db.read();
  const doc = db.data.documents.find((d) => d.id === docName);
  if (!doc) return; // document was deleted while this Y.Doc was still live
  doc.yjsState = Buffer.from(Y.encodeStateAsUpdate(ydoc)).toString("base64");
  doc.content = ydoc.getText("content").toString();
  doc.updatedAt = new Date().toISOString();
  maybeAutoSnapshot(docName, doc.content);

  const buffered = contributionBuffers.get(docName);
  if (buffered && buffered.size > 0) {
    doc.contributions ||= {};
    for (const [userId, delta] of buffered) {
      const existing = doc.contributions[userId] || { editCount: 0, charsAdded: 0 };
      existing.editCount += delta.editCount;
      existing.charsAdded += delta.charsAdded;
      doc.contributions[userId] = existing;
    }
    contributionBuffers.delete(docName);
  }

  await db.write();
}

setPersistence({
  bindState: async (docName, ydoc) => {
    await db.read();
    const doc = db.data.documents.find((d) => d.id === docName);
    if (doc?.yjsState) {
      Y.applyUpdate(ydoc, Buffer.from(doc.yjsState, "base64"));
    } else if (doc?.content) {
      // First time this doc is opened under the new Yjs model: seed the
      // CRDT text from whatever plain-text content it already had.
      ydoc.getText("content").insert(0, doc.content);
    }
    lastKnownLength.set(docName, ydoc.getText("content").length);

    const debounced = debounce(() => persistNow(docName, ydoc), 1000, { maxWait: 5000 });
    debouncedSavers.set(docName, debounced);
    ydoc.on("update", debounced);

    // Attributes each update to the connection that sent it (y-websocket
    // passes the WS connection through as the Yjs transaction origin — see
    // messageListener's readSyncMessage(decoder, encoder, doc, conn) call —
    // and wrapConnectionForRole above already tags that connection with
    // .userId). A net growth in document length counts as "contribution";
    // we don't try to decode exactly which characters were whose within one
    // update, so concurrent edits split across a shared debounce window are
    // an approximation, not a byte-exact audit trail.
    ydoc.on("update", (_update, origin) => {
      const newLen = ydoc.getText("content").length;
      const prevLen = lastKnownLength.get(docName) ?? newLen;
      lastKnownLength.set(docName, newLen);
      if (origin?.userId) bumpContribution(docName, origin.userId, newLen - prevLen);
    });
  },
  writeState: async (docName, ydoc) => {
    debouncedSavers.get(docName)?.cancel();
    debouncedSavers.delete(docName);
    await persistNow(docName, ydoc);
  }
});

// Called by the REST delete route so a deleted document doesn't linger as a
// live in-memory Y.Doc that keeps accepting edits from still-open tabs.
export function dropLiveDoc(docName) {
  debouncedSavers.get(docName)?.cancel();
  debouncedSavers.delete(docName);
  contributionBuffers.delete(docName);
  lastKnownLength.delete(docName);
  const liveDoc = docs.get(docName);
  if (liveDoc) {
    liveDoc.conns.forEach((_, conn) => conn.close());
    docs.delete(docName);
  }
}
