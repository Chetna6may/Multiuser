# StudySync

A real-time collaborative study/document workspace: accounts, per-document
sharing with roles, a rich-text editor with live cursors, task tracking,
contribution analytics, and true conflict-free concurrent editing (Yjs CRDT)
instead of last-write-wins.

## Stack

- **Express** — REST API (auth, document CRUD, sharing, tasks, insights)
- **Yjs + `y-websocket`** over a raw `ws` WebSocket — real-time collaborative
  editing and presence
- **Quill + `y-quill` + `quill-cursors`** — rich-text editor with live,
  colored remote cursors, bound to the shared Yjs document
- **lowdb** (`db.json`) — storage for users, documents, and tasks, including
  the persisted Yjs state so edits survive a restart (see **Deployment**
  below — this needs a persistent disk in production)
- **jsonwebtoken** / **bcryptjs** / **google-auth-library** — auth
- **`@google/genai`** — optional AI (Summarize / Fix Grammar)
- **`docx`** (server) / **`jspdf`** (client) — Word/PDF export, both parsing
  the same Quill Delta via [deltaToBlocks.js](deltaToBlocks.js)

## Running it

```bash
npm install
JWT_SECRET=some-long-random-string npm start
```

Then open `http://localhost:3000`.

| Env var           | Default (dev only)      | Notes                                   |
|-------------------|--------------------------|------------------------------------------|
| `PORT`            | `3000`                   |                                          |
| `JWT_SECRET`      | `dev-secret-change-me`   | **Set this in any real deployment** — the default is intentionally insecure and the server warns on startup if it's missing. |
| `GOOGLE_CLIENT_ID`| _(unset)_                | Enables the "Continue with Google" button. See setup below. Without it, the button just stays hidden — nothing breaks. |
| `GEMINI_API_KEY`  | _(unset)_                | Enables the AI Summarize / Fix Grammar buttons (Google Gemini). Without it, those buttons stay hidden. |
| `GEMINI_MODEL`    | `gemini-3.6-flash`       | Override if Google retires the default model — [services/ai.js](services/ai.js) will tell you the current recommended replacement in its error message if the configured one 404s. |
| `DB_PATH`         | `db.json`                | Where lowdb writes. Point this at a persistent disk in production — see **Deployment** below. |
| `VERSION_INTERVAL_MS` | `600000` (10 min)    | Minimum time between automatic version-history snapshots per document (a manual "Save Version Now" always saves immediately). |

### Setting up "Continue with Google"

1. Go to [Google Cloud Console → Credentials](https://console.cloud.google.com/apis/credentials) (create a project first if you don't have one).
2. **Configure consent screen** if prompted — choose "External", fill in an app name and your email, and save (you can leave it in "Testing" mode for local use).
3. **Create Credentials → OAuth client ID** → Application type: **Web application**.
4. Under **Authorized JavaScript origins**, add `http://localhost:3000` (and any other origin you'll run this from). No redirect URI is needed — the frontend uses Google's popup-based Identity Services flow, not a redirect.
5. Copy the generated **Client ID** and run the server with it:
   ```bash
   GOOGLE_CLIENT_ID=your-client-id.apps.googleusercontent.com JWT_SECRET=... npm start
   ```
6. Reload the page — the "Continue with Google" button appears automatically once `/api/config` reports a `googleClientId`.

The server verifies every Google credential server-side via `google-auth-library` before trusting it — see [routes/auth.js](routes/auth.js).

### Setting up AI features (Gemini)

1. Get a free API key from [Google AI Studio](https://aistudio.google.com/apikey).
2. Run the server with it: `GEMINI_API_KEY=your-key npm start`.
3. The ✨ Summarize and ✨ Fix Grammar buttons appear in the editor toolbar automatically. "Fix Grammar" shows the suggestion in a side panel — nothing is written to the document until you click **Apply**, and applying it goes through the same CRDT diff as normal typing so it merges cleanly with anyone else editing at the same time.

## How collaboration works

Each document has its own room at `ws://<host>/yjs/<docId>?token=<jwt>`.
The WebSocket upgrade is authenticated and access-checked (owner or
collaborator only) *before* the connection is handed to `y-websocket` — an
unauthorized user can't join a room at all, let alone see its content.

Once connected, edits are synced as Yjs CRDT updates: concurrent edits from
different users merge automatically without clobbering each other, and every
connected client converges to the same text. Presence (who's currently
viewing) rides on Yjs's built-in awareness protocol.

The server debounces persistence (1s, 5s max wait) so it isn't writing the
full document to disk on every keystroke — see [yjsPersistence.js](yjsPersistence.js).

## Roles

Each document has one **owner** (rename/delete/share) and any number of
collaborators, each either an **editor** or a **viewer**. Viewer enforcement
isn't just a hidden toolbar — the server inspects every incoming WebSocket
message and drops content-changing updates from a viewer's connection before
they ever reach the shared document (`wrapConnectionForRole` in
[yjsPersistence.js](yjsPersistence.js)), so a viewer can't write even by
talking to the socket directly. A role change force-disconnects that user's
live connection so it takes effect immediately rather than on their next
natural reconnect.

## REST API

All `/api/documents` routes require `Authorization: Bearer <token>`.

| Method | Path                              | Description                          |
|--------|------------------------------------|---------------------------------------|
| POST   | `/api/auth/register`              | `{ username, password }` → `{ token, user }` |
| POST   | `/api/auth/login`                 | `{ username, password }` → `{ token, user }` |
| POST   | `/api/auth/google`                | `{ credential }` (Google ID token) → `{ token, user }` |
| GET    | `/api/documents`                  | List documents you own or collaborate on |
| POST   | `/api/documents`                  | `{ title }` → create a document (you become owner) |
| GET    | `/api/documents/:id`              | Get one document (owner/collaborator only) |
| PATCH  | `/api/documents/:id`              | `{ title }` → rename (owner only)     |
| DELETE | `/api/documents/:id`              | Delete (owner only)                   |
| POST   | `/api/documents/:id/share`        | `{ username, role }` (`role`: `"editor"` \| `"viewer"`, defaults to editor) → grant access (owner only) |
| PATCH  | `/api/documents/:id/share/:userId`| `{ role }` → change a collaborator's role (owner only) |
| DELETE | `/api/documents/:id/share/:userId`| Revoke a collaborator (owner only)    |
| POST   | `/api/ai/:docId/summarize`        | `{ text }` → `{ summary }` (requires access to the doc + `GEMINI_API_KEY`) |
| POST   | `/api/ai/:docId/grammar`          | `{ text }` → `{ corrected }` (same requirements) |
| GET    | `/api/documents/:docId/tasks`     | List tasks on a document |
| POST   | `/api/documents/:docId/tasks`     | `{ text, assigneeId?, dueDate?, priority? }` → create (owner/editor only) |
| PATCH  | `/api/documents/:docId/tasks/:taskId` | Update any of `{ text, assigneeId, dueDate, priority, status }` (owner/editor only) |
| DELETE | `/api/documents/:docId/tasks/:taskId` | Delete a task (owner/editor only) |
| GET    | `/api/documents/:docId/insights`  | Word count, task counts, and a per-user contribution breakdown |
| GET    | `/api/documents/:docId/versions`  | List version-history checkpoints (metadata only) |
| POST   | `/api/documents/:docId/versions`  | `{ text, label? }` → save a manual checkpoint now (owner/editor only) |
| GET    | `/api/documents/:docId/versions/:versionId` | Full content of one checkpoint (for preview/restore) |
| DELETE | `/api/documents/:docId/versions/:versionId` | Delete a checkpoint (owner/editor only) |
| POST   | `/api/documents/:docId/export/docx` | `{ delta }` (Quill Delta) → streams back a `.docx` file |
| GET    | `/api/documents/:docId/comments`  | List comment threads on a document |
| POST   | `/api/documents/:docId/comments`  | `{ text, anchorStart, anchorEnd, quotedText }` → start a thread on a text range |
| POST   | `/api/documents/:docId/comments/:threadId/replies` | `{ text }` → reply to a thread |
| PATCH  | `/api/documents/:docId/comments/:threadId` | `{ resolved }` → resolve/reopen a thread |
| DELETE | `/api/documents/:docId/comments/:threadId` | Delete a thread (thread author or doc owner only) |
| GET    | `/api/config`                     | Public — `{ googleClientId, aiEnabled }`, tells the frontend which optional features are on |

## Deployment

**Build & start** — most PaaS platforms just need:
```
Build command: npm install
Start command: npm start
```
`npm install` triggers a `postinstall` step that rebuilds
`public/vendor/*.bundle.*` (Yjs/Quill, bundled locally instead of pulled
from a CDN). That step is allowed to fail silently on purpose — see
[build-src/postinstall.mjs](build-src/postinstall.mjs) — because those
bundle files are also committed to the repo as a fallback, so a production
install that skips `devDependencies` (and therefore doesn't have `esbuild`)
still serves a working app instead of a broken deploy.

**Data persistence — read this before deploying anywhere:** everything
(users, documents, tasks) lives in one local file, `db.json`, written via
lowdb. That file needs to sit on a **persistent disk**. A lot of hosting
platforms — free-tier Render, Heroku dynos, most container/serverless
platforms without an attached volume — wipe the local filesystem on every
restart or redeploy, which means all data disappears the next time the app
restarts. Before deploying:
- Set `DB_PATH` to a path on a mounted persistent disk (e.g.
  `DB_PATH=/data/db.json` on Render, with a Disk attached at `/data`) — see
  [db.js](db.js). Leave it unset for local dev; it defaults to `./db.json`.
- Or, for anything past a demo, swap lowdb for a real database
  (Postgres/Mongo) — every route already goes through `db.read()` /
  `db.write()` / `db.data`, so `db.js` is the only file that would need to
  change.

**WebSocket pass-through:** live collaboration runs over a raw WebSocket on
the same port as the HTTP server. Render, Railway, Fly.io, and Heroku all
proxy this through natively. Self-hosting behind nginx needs
`proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection "upgrade";`
on the relevant `location` block, or WebSocket upgrades get silently dropped.

**Single instance only, for now:** live document state (in-memory Yjs docs,
open socket connections, contribution counters) lives in one Node process's
memory. Running multiple instances behind a load balancer would split users
across processes that don't share that state — two people on different
instances editing the same doc wouldn't see each other's live changes (they
would still each see the last-persisted version on reload, since disk state
is shared). A single instance/dyno has no such issue. Scaling beyond one
instance needs a shared Yjs backing store (e.g. `y-redis`) or sticky
sessions that pin a document's users to the same instance.

**Env vars:** `JWT_SECRET` is the only one that's truly required in
production — see the table above for all of them. `PORT` is usually set
automatically by the platform.

**CORS:** currently wide open (`cors()` with no origin restriction), since
the frontend is only ever served from this same Express server. If you
split the frontend onto a different origin, restrict this.

### Deploying to Render, step by step

1. Push this repo to GitHub (Render deploys from a connected git repo).
   If `package.json` sits at the repo root (as in this repo), no **Root
   Directory** override is needed; set one only if you've nested the app
   in a subfolder.
2. Render dashboard → **New → Web Service** → connect the repo.
3. **Runtime**: Node (auto-detected). **Build Command**: `npm install`.
   **Start Command**: `npm start`.
4. **Environment** tab → add `JWT_SECRET` (any long random string) —
   the app won't run securely without it. Add `GOOGLE_CLIENT_ID` /
   `GEMINI_API_KEY` / `GEMINI_MODEL` too if you want those features live.
   Don't set `PORT` — Render injects it automatically and the app already
   reads `process.env.PORT`.
5. **Persistence (do this or your data resets on every deploy/restart):**
   Render's **free instance type has no persistent disk** — only paid
   instance types (Starter and up) can attach one. If you're on a paid
   instance: service → **Disks** tab → add a disk mounted at `/data`, then
   set the env var `DB_PATH=/data/db.json`. On the free tier, accept that
   `db.json` resets on every redeploy/spin-down-and-restart, or point
   `DB_PATH` at an external database instead (see **Data persistence**
   above).
6. If you set up Google sign-in, add your Render URL (e.g.
   `https://your-service.onrender.com`) to **Authorized JavaScript origins**
   in Google Cloud Console — the `localhost` entry from local dev won't work
   in production.
7. WebSockets need no extra config — Render proxies them natively.
8. Deploy. First boot with no `DB_PATH` disk configured starts with an
   empty `db.json` (no demo `alice`/`bob` accounts — those only exist in
   your local dev copy, which is gitignored and never pushed).

## Known limitations / good next steps

- See **Deployment** above for the `db.json`/persistent-disk and
  single-instance caveats — the biggest risks if you actually deploy this.
- Version history stores plain-text snapshots, not full Yjs state — a
  restore replays as a normal diff-based edit rather than a byte-exact
  rollback of formatting-level CRDT history.
- Contribution tracking (`/insights`) measures net characters added per
  connection, not a byte-exact "who typed what" audit trail — see the
  comment above the update listener in [yjsPersistence.js](yjsPersistence.js).
- Comments anchor to a text range via Yjs relative positions (see
  `resolveAnchorText` in [public/app.js](public/app.js)), so a thread stays
  attached to "this sentence" even after edits earlier in the document shift
  everything after it — but there's no inline highlight marking the
  commented text in the editor itself, only in the Comments panel list.
  @mentions are plain `@username` text matching, not a live autocomplete.
- PDF export renders each block's full text at one uniform style (bold
  headers, italic quotes, monospace code) — inline bold/italic *within* a
  paragraph isn't preserved, since jsPDF's low-level text API has no
  built-in mixed-style line layout. DOCX export doesn't have this limit
  (the `docx` library lays out `TextRun`s natively), so it's the more
  faithful export if formatting matters.
