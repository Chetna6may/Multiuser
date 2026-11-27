import "dotenv/config";
import express from "express";
import { createServer } from "http";
import { WebSocketServer } from "ws";
import cors from "cors";
import path from "path";
import { fileURLToPath } from "url";
import { setupWSConnection } from "y-websocket/bin/utils";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

import authRoutes from "./routes/auth.js";
import docRoutes from "./routes/documents.js";
import aiRoutes from "./routes/ai.js";
import configRoutes from "./routes/config.js";
import taskRoutes from "./routes/tasks.js";
import insightsRoutes from "./routes/insights.js";
import versionRoutes from "./routes/versions.js";
import exportRoutes from "./routes/export.js";
import commentRoutes from "./routes/comments.js";
import { verifyToken } from "./middleware/auth.js";
import { db } from "./db.js";
import { wrapConnectionForRole } from "./yjsPersistence.js"; // also registers the Yjs <-> lowdb persistence bridge

const app = express();
const httpServer = createServer(app);

app.use(cors());
app.use(express.json());
app.use("/api/auth", authRoutes);
app.use("/api/documents", docRoutes);
app.use("/api/documents/:docId/tasks", taskRoutes);
app.use("/api/documents/:docId/insights", insightsRoutes);
app.use("/api/documents/:docId/versions", versionRoutes);
app.use("/api/documents/:docId/export", exportRoutes);
app.use("/api/documents/:docId/comments", commentRoutes);
app.use("/api/ai", aiRoutes);
app.use("/api/config", configRoutes);
app.use(express.static("public"));

// SPA fallback: a document has a real, shareable URL (/doc/:id), but there's
// no server-side page for it — it's the same index.html, and app.js reads
// the id out of location.pathname once it loads. Without this, opening that
// URL directly (a fresh tab, a reload, someone pasting a shared link) would
// 404 instead of loading the app. Keep unmatched /api/* paths as JSON 404s
// rather than silently handing them the HTML shell.
app.use((req, res) => {
  if (req.path.startsWith("/api/")) {
    return res.status(404).json({ error: "Not found" });
  }
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// Live collaborative editing runs over a raw WebSocket (Yjs CRDT), separate
// from the REST API. Every doc gets its own room at /yjs/<docId>?token=<jwt>.
// Auth + per-document access control is enforced here, before the socket is
// ever handed to y-websocket, so an unauthorized user can't join a room.
const wss = new WebSocketServer({ noServer: true });

httpServer.on("upgrade", async (req, socket, head) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (!url.pathname.startsWith("/yjs/")) {
      socket.destroy();
      return;
    }
    const docId = url.pathname.slice("/yjs/".length);
    const token = url.searchParams.get("token");

    let user;
    try {
      user = verifyToken(token || "");
    } catch {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }

    await db.read();
    const doc = db.data.documents.find((d) => d.id === docId);
    const role = doc
      ? doc.ownerId === user.id
        ? "owner"
        : doc.collaborators.find((c) => c.userId === user.id)?.role || null
      : null;
    if (!role) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }

    req.docId = docId;
    req.authedUser = user;
    req.readOnly = role === "viewer";
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  } catch (err) {
    console.error("WebSocket upgrade failed:", err);
    socket.destroy();
  }
});

wss.on("connection", (conn, req) => {
  const handle = wrapConnectionForRole(conn, { userId: req.authedUser.id, readOnly: req.readOnly });
  setupWSConnection(handle, req, { docName: req.docId });
});

const PORT = process.env.PORT || 3000;
httpServer.listen(PORT, () => console.log(`Server running on port ${PORT}`));
