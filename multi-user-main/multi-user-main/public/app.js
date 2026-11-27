// Bundled locally (npm run build:collab) instead of pulled from a CDN at
// runtime — a blocked/unreachable esm.sh request used to take the whole
// module down, breaking login and everything else on the page with it.
import { Y, WebsocketProvider, Quill, QuillBinding, jsPDF, deltaToBlocks } from "/vendor/collab.bundle.js";

// ---------------------------------------------------------------------------
// Dark mode — runs before anything else so it works on every screen
// (including the login page, before any auth state exists). The inline
// <script> at the top of index.html already applied a saved choice before
// first paint to avoid a flash; this just keeps the toggle button + the
// "system" fallback in sync afterward.
// ---------------------------------------------------------------------------

function effectiveTheme() {
  const stored = localStorage.getItem("theme");
  if (stored === "light" || stored === "dark") return stored;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function applyTheme(stored) {
  if (stored === "light" || stored === "dark") {
    document.documentElement.setAttribute("data-theme", stored);
  } else {
    document.documentElement.removeAttribute("data-theme");
  }
  const isDark = effectiveTheme() === "dark";
  document.querySelector("#themeToggleBtn .icon-sun").hidden = !isDark;
  document.querySelector("#themeToggleBtn .icon-moon").hidden = isDark;
}

document.getElementById("themeToggleBtn").addEventListener("click", () => {
  const next = effectiveTheme() === "dark" ? "light" : "dark";
  localStorage.setItem("theme", next);
  applyTheme(next);
});

applyTheme(localStorage.getItem("theme"));

// ---------------------------------------------------------------------------
// State + tiny auth-aware fetch wrapper
// ---------------------------------------------------------------------------

let token = localStorage.getItem("token") || null;
let currentUser = JSON.parse(localStorage.getItem("user") || "null");
let currentDoc = null;   // the document object currently open in the editor
let provider = null;     // active WebsocketProvider, torn down on navigation
let ydoc = null;
let quillEditor = null;  // active Quill instance, torn down on navigation
let quillBinding = null; // y-quill binding tying quillEditor to ydoc's Y.Text
let serverConfig = { googleClientId: null, aiEnabled: false };
let allDocs = [];         // last fetched document list, filtered client-side
let activeFilter = "all"; // "all" | "owned" | "shared" — driven by the sidebar

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {})
    }
  });
  if (res.status === 401) {
    logout();
    throw new Error("Session expired — please log in again.");
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Request failed (${res.status})`);
  }
  return res.status === 204 ? null : res.json();
}

// ---------------------------------------------------------------------------
// View switching
// ---------------------------------------------------------------------------

const views = {
  auth: document.getElementById("authView"),
  dashboard: document.getElementById("dashboardView"),
  editor: document.getElementById("editorView")
};

function showView(name) {
  for (const [key, el] of Object.entries(views)) el.hidden = key !== name;
}

// ---------------------------------------------------------------------------
// Routing: each document gets a real URL (/doc/<id>) via the History API.
// This is what makes the browser's own back/forward buttons work (previously
// the URL never changed, so there was nothing for them to navigate between)
// and what makes a document link something you can actually copy and share.
// ---------------------------------------------------------------------------

function docIdFromUrl() {
  const match = location.pathname.match(/^\/doc\/([^/]+)$/);
  return match ? decodeURIComponent(match[1]) : null;
}

function navigateToDoc(id, { replace = false } = {}) {
  const url = `/doc/${encodeURIComponent(id)}`;
  if (location.pathname === url) return;
  history[replace ? "replaceState" : "pushState"]({}, "", url);
}

function navigateToDashboard({ replace = false } = {}) {
  if (location.pathname === "/") return;
  history[replace ? "replaceState" : "pushState"]({}, "", "/");
}

// Re-derives which view should be showing from the current URL. Used both
// on first load and whenever the browser fires popstate (back/forward) —
// unlike the explicit nav helpers above, this never itself pushes history,
// since the URL bar already reflects where the user navigated to.
function route() {
  const docId = docIdFromUrl();
  if (docId) {
    openDocument(docId);
  } else {
    loadDashboard();
  }
}

window.addEventListener("popstate", () => {
  if (token && currentUser) route();
});

function logout() {
  token = null;
  currentUser = null;
  localStorage.removeItem("token");
  localStorage.removeItem("user");
  teardownEditor();
  navigateToDashboard({ replace: true });
  showView("auth");
}

// ---------------------------------------------------------------------------
// Auth screen
// ---------------------------------------------------------------------------

document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    tab.classList.add("active");
    document.getElementById("loginForm").hidden = tab.dataset.tab !== "login";
    document.getElementById("registerForm").hidden = tab.dataset.tab !== "register";
  });
});

document.getElementById("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = document.getElementById("loginError");
  errEl.textContent = "";
  try {
    const { token: t, user } = await api("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({
        username: document.getElementById("loginUsername").value,
        password: document.getElementById("loginPassword").value
      })
    });
    onAuthenticated(t, user);
  } catch (err) {
    errEl.textContent = err.message;
  }
});

document.getElementById("registerForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = document.getElementById("registerError");
  errEl.textContent = "";
  try {
    const { token: t, user } = await api("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({
        username: document.getElementById("registerUsername").value,
        password: document.getElementById("registerPassword").value
      })
    });
    onAuthenticated(t, user);
  } catch (err) {
    errEl.textContent = err.message;
  }
});

function onAuthenticated(t, user) {
  token = t;
  currentUser = user;
  localStorage.setItem("token", token);
  localStorage.setItem("user", JSON.stringify(user));
  document.getElementById("whoami").textContent = `Signed in as ${user.username}`;
  // Honor whatever URL the user actually landed on (e.g. a shared doc link
  // opened while logged out) instead of always dropping them on the dashboard.
  route();
}

document.getElementById("logoutBtn").addEventListener("click", logout);

// ---------------------------------------------------------------------------
// Google Sign-In
// ---------------------------------------------------------------------------

function initGoogleSignIn() {
  if (!serverConfig.googleClientId) return; // not configured on the server — button stays hidden
  if (!window.google?.accounts?.id) {
    // The GSI script tag loads with `defer`; on the rare chance it hasn't
    // finished executing yet, retry shortly instead of silently failing.
    setTimeout(initGoogleSignIn, 200);
    return;
  }
  window.google.accounts.id.initialize({
    client_id: serverConfig.googleClientId,
    callback: handleGoogleCredentialResponse
  });
  document.getElementById("googleAuthSection").hidden = false;
  window.google.accounts.id.renderButton(document.getElementById("googleBtnContainer"), {
    theme: "outline",
    size: "large",
    width: 300,
    text: "continue_with"
  });
}

async function handleGoogleCredentialResponse(response) {
  const errEl = document.getElementById("loginError");
  errEl.textContent = "";
  try {
    const { token: t, user } = await api("/api/auth/google", {
      method: "POST",
      body: JSON.stringify({ credential: response.credential })
    });
    onAuthenticated(t, user);
  } catch (err) {
    errEl.textContent = err.message;
  }
}

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------

document.getElementById("createDocBtn").addEventListener("click", () => {
  const row = document.getElementById("newDocRow");
  row.hidden = !row.hidden;
  if (!row.hidden) document.getElementById("newDocTitle").focus();
});

document.getElementById("cancelCreateBtn").addEventListener("click", () => {
  document.getElementById("newDocRow").hidden = true;
  document.getElementById("newDocTitle").value = "";
});

document.getElementById("confirmCreateBtn").addEventListener("click", () => createDocument());
document.getElementById("newDocTitle").addEventListener("keydown", (e) => {
  if (e.key === "Enter") createDocument();
});

async function createDocument() {
  const input = document.getElementById("newDocTitle");
  const title = input.value.trim();
  const errEl = document.getElementById("dashboardError");
  errEl.textContent = "";
  if (!title) return;
  try {
    const doc = await api("/api/documents", { method: "POST", body: JSON.stringify({ title }) });
    input.value = "";
    document.getElementById("newDocRow").hidden = true;
    await loadDashboard();
    openDocument(doc.id);
  } catch (err) {
    errEl.textContent = err.message;
  }
}

// Someone shares a document link with you (from the editor's "Copy Link"
// button) — paste it here to jump straight to it. Accepts either the full
// URL or just the bare document id.
function extractDocId(pasted) {
  const value = pasted.trim();
  if (!value) return null;
  try {
    const url = new URL(value, location.origin);
    const match = url.pathname.match(/^\/doc\/([^/]+)$/);
    if (match) return decodeURIComponent(match[1]);
  } catch {
    // not a URL at all — fall through and treat it as a bare id
  }
  return value;
}

document.getElementById("openLinkBtn").addEventListener("click", () => openFromPastedLink());
document.getElementById("openLinkInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") openFromPastedLink();
});

function openFromPastedLink() {
  const input = document.getElementById("openLinkInput");
  const errEl = document.getElementById("openLinkError");
  errEl.textContent = "";
  const id = extractDocId(input.value);
  if (!id) return;
  const docListError = document.getElementById("dashboardError");
  docListError.textContent = "";
  openDocument(id).then(() => {
    // openDocument() redirects back to the dashboard on failure (bad id, no
    // access, deleted doc) and writes into dashboardError — surface it here
    // too since this input is what the user actually typed into.
    if (!views.editor.hidden) input.value = "";
    else if (docListError.textContent) errEl.textContent = docListError.textContent;
  });
}

document.getElementById("searchInput").addEventListener("input", renderDocGrid);

document.querySelectorAll(".nav-item").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".nav-item").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    activeFilter = btn.dataset.filter;
    document.getElementById("docListHeading").textContent = btn.textContent.trim();
    renderDocGrid();
  });
});

function timeAgo(iso) {
  const seconds = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

async function loadDashboard() {
  // Fetch first, switch views only once we actually have authenticated data
  // in hand — otherwise a stale/expired token in localStorage would flash
  // the dashboard shell before the failed request logs the user back out.
  const errEl = document.getElementById("dashboardError");
  errEl.textContent = "";
  let docs;
  try {
    docs = await api("/api/documents");
  } catch (err) {
    if (token) errEl.textContent = err.message; // still logged in — a non-auth error
    return; // 401 already routed us to logout()/the auth view
  }

  allDocs = docs;
  showView("dashboard");
  document.getElementById("whoami").textContent = currentUser.username;
  const sidebarAvatar = document.getElementById("sidebarAvatar");
  sidebarAvatar.style.background = avatarColor(currentUser.username);
  sidebarAvatar.textContent = currentUser.username[0]?.toUpperCase() || "?";
  renderDocGrid();
}

// Plain inline SVG icons — no emoji anywhere in the UI.
const ICON_DOC =
  '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
  '<rect x="5" y="3" width="14" height="18" rx="2"/><line x1="8" y1="8" x2="16" y2="8"/><line x1="8" y1="12" x2="16" y2="12"/><line x1="8" y1="16" x2="12" y2="16"/></svg>';
const ICON_CLOSE =
  '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="5" y1="5" x2="19" y2="19"/><line x1="19" y1="5" x2="5" y2="19"/></svg>';
const ICON_EMPTY =
  '<svg viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' +
  '<rect x="4" y="4" width="16" height="16" rx="2"/><line x1="4" y1="9" x2="20" y2="9"/></svg>';

// Colorful gradient thumbnails, à la Floe — picked deterministically per doc
// so the same document always gets the same color.
const THUMB_GRADIENTS = [
  ["#c7d2fe", "#818cf8"],
  ["#bbf7d0", "#22c55e"],
  ["#fde68a", "#f59e0b"],
  ["#fbcfe8", "#ec4899"],
  ["#bae6fd", "#0ea5e9"],
  ["#ddd6fe", "#8b5cf6"]
];
function thumbGradient(id) {
  let hash = 0;
  for (const ch of id) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  const [a, b] = THUMB_GRADIENTS[hash % THUMB_GRADIENTS.length];
  return `linear-gradient(135deg, ${a}, ${b})`;
}

function renderDocGrid() {
  const listEl = document.getElementById("docList");
  const query = document.getElementById("searchInput").value.trim().toLowerCase();

  let docs = allDocs.filter((doc) => {
    const isOwner = doc.myRole === "owner";
    if (activeFilter === "owned" && !isOwner) return false;
    if (activeFilter === "shared" && isOwner) return false;
    return doc.title.toLowerCase().includes(query);
  });
  docs = docs.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));

  listEl.innerHTML = "";
  if (docs.length === 0) {
    listEl.innerHTML = `<div class="empty-state">${ICON_EMPTY}No documents here yet.</div>`;
    return;
  }
  for (const doc of docs) listEl.appendChild(renderDocCard(doc));
}

function renderDocCard(doc) {
  const isOwner = doc.myRole === "owner";
  const card = document.createElement("div");
  card.className = "doc-card-v2";

  const avatarNames = [doc.ownerName, ...doc.collaboratorDetails.map((c) => c.username)].filter(Boolean);
  const shown = avatarNames.slice(0, 3);
  const extra = avatarNames.length - shown.length;
  const avatarsHtml =
    shown.map((n) => `<span class="avatar" style="background:${avatarColor(n)}" title="${escapeHtml(n)}">${escapeHtml(n[0]?.toUpperCase() || "?")}</span>`).join("") +
    (extra > 0 ? `<span class="avatar-more">+${extra}</span>` : "");

  const roleLabel = isOwner ? "Owned by you" : doc.myRole === "viewer" ? "View only" : "Can edit";

  card.innerHTML = `
    <div class="doc-thumb" style="background:${thumbGradient(doc.id)}">${ICON_DOC}</div>
    <div class="doc-card-body">
      <div class="doc-card-top">
        <div class="title">${escapeHtml(doc.title)}</div>
        ${isOwner ? `<button class="kebab-btn" data-action="menu" title="More options">⋮</button>` : ""}
      </div>
      <div class="doc-meta">
        ${isOwner ? roleLabel : `Shared by ${escapeHtml(doc.ownerName || "unknown")} · ${roleLabel}`}
        · updated ${timeAgo(doc.updatedAt)}
      </div>
      <div class="doc-card-bottom">
        <div class="avatar-stack">${avatarsHtml}</div>
      </div>
    </div>
    ${isOwner ? `
      <div class="kebab-menu" hidden>
        <button data-action="rename">Rename</button>
        <button data-action="delete" class="danger-text">Delete</button>
      </div>
    ` : ""}
  `;

  card.addEventListener("click", () => openDocument(doc.id));

  const menuBtn = card.querySelector('[data-action="menu"]');
  const menu = card.querySelector(".kebab-menu");
  if (menuBtn && menu) {
    menuBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      document.querySelectorAll(".kebab-menu").forEach((m) => { if (m !== menu) m.hidden = true; });
      menu.hidden = !menu.hidden;
    });
    menu.querySelector('[data-action="rename"]').addEventListener("click", (e) => {
      e.stopPropagation();
      menu.hidden = true;
      renameDoc(doc, card);
    });
    menu.querySelector('[data-action="delete"]').addEventListener("click", (e) => {
      e.stopPropagation();
      menu.hidden = true;
      deleteDoc(doc);
    });
  }

  return card;
}

document.addEventListener("click", () => {
  document.querySelectorAll(".kebab-menu").forEach((m) => { m.hidden = true; });
});

function renameDoc(doc, card) {
  const titleEl = card.querySelector(".title");
  titleEl.innerHTML = `<input type="text" value="${escapeHtml(doc.title)}" />`;
  const input = titleEl.querySelector("input");
  input.addEventListener("click", (e) => e.stopPropagation());
  input.focus();
  input.select();
  const commit = async () => {
    const newTitle = input.value.trim();
    if (newTitle && newTitle !== doc.title) {
      try {
        await api(`/api/documents/${doc.id}`, { method: "PATCH", body: JSON.stringify({ title: newTitle }) });
      } catch (err) {
        document.getElementById("dashboardError").textContent = err.message;
      }
    }
    loadDashboard();
  };
  input.addEventListener("blur", commit);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") input.blur();
    if (e.key === "Escape") loadDashboard();
  });
}

async function deleteDoc(doc) {
  if (!confirm(`Delete "${doc.title}"? This can't be undone.`)) return;
  try {
    await api(`/api/documents/${doc.id}`, { method: "DELETE" });
    loadDashboard();
  } catch (err) {
    document.getElementById("dashboardError").textContent = err.message;
  }
}

document.getElementById("backBtn").addEventListener("click", () => {
  teardownEditor();
  navigateToDashboard();
  loadDashboard();
});

// ---------------------------------------------------------------------------
// Editor: opens a document, connects Yjs over WebSocket, binds the textarea
// ---------------------------------------------------------------------------

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str ?? "";
  return div.innerHTML;
}

function avatarColor(name) {
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return `hsl(${hash % 360}, 60%, 45%)`;
}

async function openDocument(id) {
  let doc;
  try {
    doc = await api(`/api/documents/${id}`);
  } catch (err) {
    // A bad/expired/unauthorized link (or a 401 already routed us to
    // logout()) — land somewhere real instead of leaving a blank screen.
    if (token) {
      navigateToDashboard({ replace: true });
      await loadDashboard();
      document.getElementById("dashboardError").textContent = err.message;
    }
    return;
  }
  currentDoc = doc;
  navigateToDoc(id);
  showView("editor");
  document.getElementById("docTitle").textContent = doc.title;
  setSyncStatus("offline");
  closeAiPanel();

  const isOwner = doc.myRole === "owner";
  const isViewer = doc.myRole === "viewer";
  document.getElementById("copyLinkBtn").hidden = false;
  document.getElementById("exportGroup").hidden = false;
  document.getElementById("exportError").textContent = "";
  document.getElementById("shareToggleBtn").hidden = !isOwner;
  document.getElementById("sharePanel").hidden = true;
  if (isOwner) renderShareList(doc);

  document.getElementById("viewOnlyBadge").hidden = !isViewer;

  document.getElementById("tasksToggleBtn").hidden = false;
  document.getElementById("tasksPanel").hidden = true;
  document.getElementById("taskCreateForm").hidden = true;
  document.getElementById("taskFromSelectionBtn").hidden = isViewer;

  document.getElementById("insightsToggleBtn").hidden = false;
  document.getElementById("insightsPanel").hidden = true;

  document.getElementById("historyToggleBtn").hidden = false;
  document.getElementById("historyPanel").hidden = true;
  document.getElementById("saveVersionForm").hidden = isViewer;

  // Comments don't touch the document body, so unlike Tasks/History this
  // isn't gated on isViewer — anyone with access to the doc can comment.
  document.getElementById("commentsToggleBtn").hidden = false;
  document.getElementById("commentsPanel").hidden = true;
  document.getElementById("commentCreateForm").hidden = true;

  document.getElementById("summarizeBtn").hidden = !serverConfig.aiEnabled;
  // Grammar-fix ends in an "Apply to document" write — pointless (and
  // confusing) to offer a viewer, since the server silently drops any edit
  // a read-only role sends over the live doc connection anyway.
  document.getElementById("grammarBtn").hidden = !serverConfig.aiEnabled || isViewer;

  connectEditor(doc.id, isViewer);
}

function connectEditor(docId, readOnly) {
  teardownEditor();

  ydoc = new Y.Doc();
  const wsProtocol = location.protocol === "https:" ? "wss:" : "ws:";
  provider = new WebsocketProvider(`${wsProtocol}//${location.host}/yjs`, docId, ydoc, {
    params: { token }
  });

  provider.awareness.setLocalStateField("user", {
    name: currentUser.username,
    color: avatarColor(currentUser.username)
  });
  provider.awareness.on("change", renderPresence);
  renderPresence();

  provider.on("status", ({ status }) => {
    setSyncStatus(status === "connected" ? "syncing" : "offline");
  });
  provider.on("sync", (isSynced) => {
    setSyncStatus(isSynced ? "synced" : "syncing");
  });

  // Quill auto-inserts its own toolbar DOM as a sibling of the mount point,
  // so teardownEditor() wipes the whole container back to a bare <div
  // id="editor"> before we ever create a new Quill instance here — otherwise
  // re-opening a document would stack up duplicate toolbars.
  quillEditor = new Quill("#editor", {
    theme: "snow",
    readOnly,
    placeholder: readOnly ? "" : "Start typing…",
    modules: {
      cursors: true,
      // A viewer's edits would be silently dropped server-side anyway (see
      // wrapConnectionForRole in yjsPersistence.js) — no toolbar for them,
      // so the UI doesn't offer something that can't actually do anything.
      toolbar: readOnly ? false : [
        [{ header: [1, 2, 3, false] }],
        ["bold", "italic", "underline", "strike"],
        [{ list: "ordered" }, { list: "bullet" }],
        [{ align: [] }],
        ["blockquote", "code-block", "link"],
        ["clean"]
      ]
    }
  });

  const ytext = ydoc.getText("content");
  quillBinding = new QuillBinding(ytext, quillEditor, provider.awareness);
}

function teardownEditor() {
  if (quillBinding) {
    quillBinding.destroy();
    quillBinding = null;
  }
  quillEditor = null;
  const container = document.getElementById("editorContainer");
  if (container) container.innerHTML = '<div id="editor"></div>';

  if (provider) {
    provider.disconnect();
    provider.destroy();
    provider = null;
  }
  if (ydoc) {
    ydoc.destroy();
    ydoc = null;
  }
}

function setSyncStatus(state) {
  const el = document.getElementById("syncStatus");
  el.className = `status-pill ${state}`;
  el.textContent = state === "synced" ? "Synced" : state === "syncing" ? "Syncing…" : "Offline";
}

function renderPresence() {
  const el = document.getElementById("presenceList");
  const states = Array.from(provider.awareness.getStates().values()).filter((s) => s.user);
  el.innerHTML = states
    .map(
      (s) =>
        `<span class="avatar" style="background:${s.user.color}" title="${escapeHtml(s.user.name)}">${escapeHtml(
          s.user.name[0]?.toUpperCase() || "?"
        )}</span>`
    )
    .join("");
}

// Diffs two strings down to their minimal changed span (common prefix/suffix)
// and applies just that span as a delete+insert on the Y.Text. Used both for
// live typing and for applying an AI suggestion, so either source produces
// position-accurate CRDT ops instead of "replace everything" — which would
// fight other users' cursors and defeat the point of using a CRDT.
function applyTextToYText(ytext, newValue) {
  const oldValue = ytext.toString();
  if (oldValue === newValue) return;

  let start = 0;
  const maxStart = Math.min(oldValue.length, newValue.length);
  while (start < maxStart && oldValue[start] === newValue[start]) start++;

  let oldEnd = oldValue.length;
  let newEnd = newValue.length;
  while (oldEnd > start && newEnd > start && oldValue[oldEnd - 1] === newValue[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }

  ytext.doc.transact(() => {
    if (oldEnd > start) ytext.delete(start, oldEnd - start);
    if (newEnd > start) ytext.insert(start, newValue.slice(start, newEnd));
  });
}

// ---------------------------------------------------------------------------
// Sharing panel
// ---------------------------------------------------------------------------

document.getElementById("shareToggleBtn").addEventListener("click", () => {
  closeAiPanel();
  document.getElementById("tasksPanel").hidden = true;
  document.getElementById("insightsPanel").hidden = true;
  document.getElementById("historyPanel").hidden = true;
  document.getElementById("commentsPanel").hidden = true;
  const panel = document.getElementById("sharePanel");
  panel.hidden = !panel.hidden;
});

// Copies this document's real, bookmarkable URL — anyone who already has
// (or is later granted, via the Share panel) access to the doc can open it
// straight from the link instead of hunting for it on the dashboard.
document.getElementById("copyLinkBtn").addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  const url = `${location.origin}/doc/${currentDoc.id}`;
  try {
    await navigator.clipboard.writeText(url);
  } catch {
    window.prompt("Copy this link:", url); // clipboard API blocked — fall back to a manual copy
    return;
  }
  const original = btn.textContent;
  btn.textContent = "Copied!";
  setTimeout(() => { btn.textContent = original; }, 1500);
});

function renderShareList(doc) {
  const listEl = document.getElementById("collaboratorList");
  const errEl = document.getElementById("shareError");
  listEl.innerHTML = doc.collaboratorDetails.length
    ? doc.collaboratorDetails
        .map(
          (c) => `
        <li>
          ${escapeHtml(c.username)}
          <select data-role-for="${c.id}">
            <option value="editor" ${c.role === "editor" ? "selected" : ""}>Can edit</option>
            <option value="viewer" ${c.role === "viewer" ? "selected" : ""}>Can view</option>
          </select>
          <button data-remove="${c.id}">${ICON_CLOSE}</button>
        </li>`
        )
        .join("")
    : `<li style="opacity:.6">No collaborators yet</li>`;

  listEl.querySelectorAll("select[data-role-for]").forEach((select) => {
    select.addEventListener("change", async () => {
      errEl.textContent = "";
      try {
        const updated = await api(`/api/documents/${currentDoc.id}/share/${select.dataset.roleFor}`, {
          method: "PATCH",
          body: JSON.stringify({ role: select.value })
        });
        currentDoc = updated;
        renderShareList(updated);
      } catch (err) {
        errEl.textContent = err.message;
      }
    });
  });
  listEl.querySelectorAll("button[data-remove]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      errEl.textContent = "";
      try {
        const updated = await api(`/api/documents/${currentDoc.id}/share/${btn.dataset.remove}`, { method: "DELETE" });
        currentDoc = updated;
        renderShareList(updated);
      } catch (err) {
        errEl.textContent = err.message;
      }
    });
  });
}

document.getElementById("shareForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = document.getElementById("shareUsername");
  const errEl = document.getElementById("shareError");
  errEl.textContent = "";
  const username = input.value.trim();
  const role = document.getElementById("shareRole").value;
  if (!username) return;
  try {
    const updated = await api(`/api/documents/${currentDoc.id}/share`, {
      method: "POST",
      body: JSON.stringify({ username, role })
    });
    currentDoc = updated;
    input.value = "";
    renderShareList(updated);
  } catch (err) {
    errEl.textContent = err.message;
  }
});

// ---------------------------------------------------------------------------
// Tasks panel — select text in the document, turn it into a trackable task
// (assignee / due date / priority / status) instead of just leaving it as
// prose. See routes/tasks.js for the access rules this mirrors.
// ---------------------------------------------------------------------------

let pendingTaskText = null; // the selection captured when "+ Task from Selection" was clicked

document.getElementById("tasksToggleBtn").addEventListener("click", () => {
  closeAiPanel();
  document.getElementById("sharePanel").hidden = true;
  document.getElementById("insightsPanel").hidden = true;
  document.getElementById("historyPanel").hidden = true;
  document.getElementById("commentsPanel").hidden = true;
  const panel = document.getElementById("tasksPanel");
  panel.hidden = !panel.hidden;
  if (!panel.hidden) loadTasks();
});

document.getElementById("tasksPanelClose").addEventListener("click", () => {
  document.getElementById("tasksPanel").hidden = true;
});

document.getElementById("taskFromSelectionBtn").addEventListener("click", () => {
  const errEl = document.getElementById("taskError");
  errEl.textContent = "";
  const range = quillEditor?.getSelection();
  if (!range || range.length === 0) {
    errEl.textContent = "Select some text in the document first.";
    return;
  }
  pendingTaskText = quillEditor.getText(range.index, range.length).trim();
  if (!pendingTaskText) {
    errEl.textContent = "That selection doesn't contain any text.";
    return;
  }

  document.getElementById("taskSelectedText").textContent = `"${pendingTaskText}"`;
  const assigneeSelect = document.getElementById("taskAssignee");
  const people = [
    { id: currentDoc.ownerId, username: currentDoc.ownerName },
    ...currentDoc.collaboratorDetails
  ];
  assigneeSelect.innerHTML =
    `<option value="">Unassigned</option>` +
    people.map((p) => `<option value="${p.id}">${escapeHtml(p.username)}</option>`).join("");
  document.getElementById("taskDueDate").value = "";
  document.getElementById("taskPriority").value = "medium";
  document.getElementById("taskCreateForm").hidden = false;
});

document.getElementById("taskCreateCancelBtn").addEventListener("click", () => {
  document.getElementById("taskCreateForm").hidden = true;
  pendingTaskText = null;
});

document.getElementById("taskCreateConfirmBtn").addEventListener("click", async () => {
  const errEl = document.getElementById("taskError");
  errEl.textContent = "";
  if (!pendingTaskText) return;
  try {
    await api(`/api/documents/${currentDoc.id}/tasks`, {
      method: "POST",
      body: JSON.stringify({
        text: pendingTaskText,
        assigneeId: document.getElementById("taskAssignee").value || null,
        dueDate: document.getElementById("taskDueDate").value || null,
        priority: document.getElementById("taskPriority").value
      })
    });
    pendingTaskText = null;
    document.getElementById("taskCreateForm").hidden = true;
    await loadTasks();
  } catch (err) {
    errEl.textContent = err.message;
  }
});

async function loadTasks() {
  const errEl = document.getElementById("taskError");
  try {
    const tasks = await api(`/api/documents/${currentDoc.id}/tasks`);
    renderTaskList(tasks);
  } catch (err) {
    errEl.textContent = err.message;
  }
}

function formatDueDate(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function renderTaskList(tasks) {
  const listEl = document.getElementById("taskList");
  const canEdit = currentDoc.myRole === "owner" || currentDoc.myRole === "editor";

  if (tasks.length === 0) {
    listEl.innerHTML = `<li style="opacity:.6; border:none; padding:0.25rem 0;">No tasks yet — select text above and turn it into one.</li>`;
    return;
  }

  listEl.innerHTML = tasks
    .map((t) => {
      const due = formatDueDate(t.dueDate);
      return `
      <li class="task-item ${t.status === "done" ? "done" : ""}" data-task-id="${t.id}">
        <div class="task-text">${escapeHtml(t.text)}</div>
        <div class="task-meta-row">
          <span class="task-priority ${t.priority}">${t.priority}</span>
          ${canEdit
            ? `<select class="task-status-select" ${!canEdit ? "disabled" : ""}>
                 <option value="todo" ${t.status === "todo" ? "selected" : ""}>Todo</option>
                 <option value="in_progress" ${t.status === "in_progress" ? "selected" : ""}>In Progress</option>
                 <option value="done" ${t.status === "done" ? "selected" : ""}>Done</option>
               </select>`
            : `<span>${t.status.replace("_", " ")}</span>`}
          ${t.assigneeName ? `<span>· ${escapeHtml(t.assigneeName)}</span>` : ""}
          ${due ? `<span>· due ${due}</span>` : ""}
          ${canEdit ? `<button class="task-delete" title="Delete task">${ICON_CLOSE}</button>` : ""}
        </div>
      </li>`;
    })
    .join("");

  if (!canEdit) return;

  listEl.querySelectorAll(".task-item").forEach((li) => {
    const taskId = li.dataset.taskId;
    li.querySelector(".task-status-select")?.addEventListener("change", async (e) => {
      try {
        await api(`/api/documents/${currentDoc.id}/tasks/${taskId}`, {
          method: "PATCH",
          body: JSON.stringify({ status: e.target.value })
        });
        loadTasks();
      } catch (err) {
        document.getElementById("taskError").textContent = err.message;
      }
    });
    li.querySelector(".task-delete")?.addEventListener("click", async () => {
      try {
        await api(`/api/documents/${currentDoc.id}/tasks/${taskId}`, { method: "DELETE" });
        loadTasks();
      } catch (err) {
        document.getElementById("taskError").textContent = err.message;
      }
    });
  });
}

// ---------------------------------------------------------------------------
// Insights panel — total words/tasks + a per-user contribution breakdown.
// See routes/insights.js and the contribution tracking in yjsPersistence.js.
// ---------------------------------------------------------------------------

document.getElementById("insightsToggleBtn").addEventListener("click", () => {
  closeAiPanel();
  document.getElementById("sharePanel").hidden = true;
  document.getElementById("tasksPanel").hidden = true;
  document.getElementById("historyPanel").hidden = true;
  document.getElementById("commentsPanel").hidden = true;
  const panel = document.getElementById("insightsPanel");
  panel.hidden = !panel.hidden;
  if (!panel.hidden) loadInsights();
});

document.getElementById("insightsPanelClose").addEventListener("click", () => {
  document.getElementById("insightsPanel").hidden = true;
});

async function loadInsights() {
  const statsEl = document.getElementById("insightsStats");
  const contribEl = document.getElementById("insightsContributors");
  statsEl.textContent = "Loading…";
  contribEl.innerHTML = "";
  let data;
  try {
    data = await api(`/api/documents/${currentDoc.id}/insights`);
  } catch (err) {
    statsEl.textContent = err.message;
    return;
  }

  statsEl.innerHTML = `
    <div class="insight-stat"><strong>${data.totalWords}</strong><span>words</span></div>
    <div class="insight-stat"><strong>${data.collaboratorCount}</strong><span>people</span></div>
    <div class="insight-stat"><strong>${data.openTasks}/${data.totalTasks}</strong><span>open tasks</span></div>
    <div class="insight-stat"><strong>${timeAgo(data.lastUpdated)}</strong><span>last edit</span></div>
  `;

  contribEl.innerHTML = data.contributors.length
    ? data.contributors
        .map(
          (c) => `
        <div class="contributor-row">
          <span class="avatar" style="background:${avatarColor(c.username)}">${escapeHtml(c.username[0]?.toUpperCase() || "?")}</span>
          <div class="contributor-bar-wrap">
            <div class="contributor-name">${escapeHtml(c.username)} <span>${c.percentage}%</span></div>
            <div class="contributor-bar-track"><div class="contributor-bar-fill" style="width:${c.percentage}%; background:${avatarColor(c.username)}"></div></div>
          </div>
        </div>`
        )
        .join("")
    : `<p style="color:var(--muted); font-size:0.85rem;">No edits tracked yet — contribution is measured as people type.</p>`;
}

// ---------------------------------------------------------------------------
// Version History — snapshots save automatically as people edit (throttled
// server-side, see yjsPersistence.js) plus on-demand via "Save Version Now".
// Restoring diffs the old text onto the live Y.Text (applyTextToYText) —
// same CRDT-safe path the AI "Apply to document" button uses — so a restore
// merges cleanly instead of clobbering whatever anyone else is typing.
// ---------------------------------------------------------------------------

document.getElementById("historyToggleBtn").addEventListener("click", () => {
  closeAiPanel();
  document.getElementById("sharePanel").hidden = true;
  document.getElementById("tasksPanel").hidden = true;
  document.getElementById("insightsPanel").hidden = true;
  document.getElementById("commentsPanel").hidden = true;
  const panel = document.getElementById("historyPanel");
  panel.hidden = !panel.hidden;
  if (!panel.hidden) loadVersions();
});

document.getElementById("historyPanelClose").addEventListener("click", () => {
  document.getElementById("historyPanel").hidden = true;
});

document.getElementById("saveVersionForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = document.getElementById("historyError");
  errEl.textContent = "";
  const labelInput = document.getElementById("versionLabel");
  try {
    await api(`/api/documents/${currentDoc.id}/versions`, {
      method: "POST",
      body: JSON.stringify({ text: ydoc.getText("content").toString(), label: labelInput.value.trim() || undefined })
    });
    labelInput.value = "";
    await loadVersions();
  } catch (err) {
    errEl.textContent = err.message;
  }
});

async function loadVersions() {
  const errEl = document.getElementById("historyError");
  errEl.textContent = "";
  let versions;
  try {
    versions = await api(`/api/documents/${currentDoc.id}/versions`);
  } catch (err) {
    errEl.textContent = err.message;
    return;
  }
  renderVersionList(versions);
}

function renderVersionList(versions) {
  const listEl = document.getElementById("versionList");
  const canEdit = currentDoc.myRole === "owner" || currentDoc.myRole === "editor";

  if (versions.length === 0) {
    listEl.innerHTML = `<li style="opacity:.6; border:none; padding:0.25rem 0;">No versions yet — one saves automatically as you edit.</li>`;
    return;
  }

  listEl.innerHTML = versions
    .map(
      (v) => `
      <li class="version-item" data-version-id="${v.id}">
        <div class="version-info">
          <div class="version-label">${v.createdByName ? escapeHtml(v.label || "Checkpoint") : "Auto-saved"}</div>
          <div class="version-meta">${v.createdByName ? `by ${escapeHtml(v.createdByName)} · ` : ""}${timeAgo(v.createdAt)} · ${v.wordCount} words</div>
        </div>
        <div class="version-actions">
          <button class="ghost version-preview-btn" type="button">Preview</button>
          ${canEdit ? `<button class="ghost version-restore-btn" type="button">Restore</button>` : ""}
          ${canEdit ? `<button class="version-delete-btn" type="button" title="Delete version">${ICON_CLOSE}</button>` : ""}
        </div>
        <div class="version-preview" hidden></div>
      </li>`
    )
    .join("");

  listEl.querySelectorAll(".version-item").forEach((li) => {
    const versionId = li.dataset.versionId;

    li.querySelector(".version-preview-btn").addEventListener("click", async () => {
      const previewEl = li.querySelector(".version-preview");
      if (!previewEl.hidden) {
        previewEl.hidden = true;
        return;
      }
      previewEl.hidden = false;
      previewEl.textContent = "Loading…";
      try {
        const full = await api(`/api/documents/${currentDoc.id}/versions/${versionId}`);
        previewEl.textContent = full.content || "(empty)";
      } catch (err) {
        previewEl.textContent = err.message;
      }
    });

    li.querySelector(".version-restore-btn")?.addEventListener("click", async () => {
      const errEl = document.getElementById("historyError");
      errEl.textContent = "";
      if (!confirm("Restore this version? This will change the current document (merging in as a normal edit, so it won't erase anyone else's in-progress changes).")) return;
      try {
        const full = await api(`/api/documents/${currentDoc.id}/versions/${versionId}`);
        applyTextToYText(ydoc.getText("content"), full.content);
        document.getElementById("historyPanel").hidden = true;
      } catch (err) {
        errEl.textContent = err.message;
      }
    });

    li.querySelector(".version-delete-btn")?.addEventListener("click", async () => {
      try {
        await api(`/api/documents/${currentDoc.id}/versions/${versionId}`, { method: "DELETE" });
        loadVersions();
      } catch (err) {
        document.getElementById("historyError").textContent = err.message;
      }
    });
  });
}

// ---------------------------------------------------------------------------
// Export (PDF / DOCX) — both parse the same Quill Delta via deltaToBlocks()
// (deltaToBlocks.js, shared with the server). PDF is generated fully
// client-side with jsPDF; DOCX generation needs a real zip/XML writer
// (the `docx` package), so that one's a quick round-trip to
// POST /api/documents/:id/export/docx, which streams back a file instead of
// JSON — downloaded here by pointing a throwaway <a> at the response blob.
// ---------------------------------------------------------------------------

function safeFilename(title) {
  return (title || "document").replace(/[^\w\- ]+/g, "").trim() || "document";
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function exportPdf(blocks, filename) {
  const doc = new jsPDF({ unit: "pt", format: "a4" });
  const marginX = 48;
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const maxWidth = pageWidth - marginX * 2;
  let y = 56;
  let orderedCounter = 0;

  function ensureSpace(lineHeight) {
    if (y + lineHeight > pageHeight - 48) {
      doc.addPage();
      y = 56;
    }
  }

  for (const block of blocks) {
    if (block.type !== "list-item") orderedCounter = 0;

    let fontSize = 11;
    let fontStyle = "normal";
    let font = "helvetica";
    let prefix = "";
    if (block.type === "header") {
      fontSize = block.level === 1 ? 20 : block.level === 2 ? 16 : 13;
      fontStyle = "bold";
    } else if (block.type === "blockquote") {
      fontStyle = "italic";
    } else if (block.type === "code-block") {
      font = "courier";
    } else if (block.type === "list-item") {
      prefix = block.listType === "ordered" ? `${++orderedCounter}. ` : "• ";
    }

    doc.setFont(font, fontStyle);
    doc.setFontSize(fontSize);

    // Inline bold/italic within a paragraph isn't rendered per-run here —
    // jsPDF's low-level text API has no built-in mixed-style line layout,
    // and hand-rolling one is out of scope for this. DOCX (below) keeps
    // full per-run fidelity instead, via docx's native TextRun support.
    const text = prefix + block.runs.map((r) => r.text).join("");
    const wrapped = doc.splitTextToSize(text || " ", maxWidth);
    for (const line of wrapped) {
      ensureSpace(fontSize * 1.4);
      doc.text(line, marginX, y);
      y += fontSize * 1.4;
    }
    y += 6;
  }

  doc.save(filename);
}

async function exportDocx(delta, filename) {
  const res = await fetch(`/api/documents/${currentDoc.id}/export/docx`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ delta })
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Export failed (${res.status})`);
  }
  downloadBlob(await res.blob(), filename);
}

document.getElementById("exportBtn").addEventListener("click", async () => {
  const btn = document.getElementById("exportBtn");
  const errEl = document.getElementById("exportError");
  errEl.textContent = "";
  const format = document.getElementById("exportFormat").value;
  const delta = quillEditor.getContents();
  const baseName = safeFilename(currentDoc.title);

  const original = btn.textContent;
  btn.textContent = "Exporting…";
  btn.disabled = true;
  try {
    if (format === "pdf") {
      exportPdf(deltaToBlocks(delta.ops), `${baseName}.pdf`);
    } else {
      await exportDocx(delta, `${baseName}.docx`);
    }
  } catch (err) {
    errEl.textContent = err.message;
  } finally {
    btn.textContent = original;
    btn.disabled = false;
  }
});

// ---------------------------------------------------------------------------
// Comments — anchored to a text range via Yjs relative positions, so a
// comment stays attached to "this sentence" even after edits earlier in the
// document shift everything after it (a plain character offset wouldn't
// survive that). Positions are computed/resolved client-side, since only
// the client holds a live Y.Doc; the server just stores the opaque JSON
// blobs Y.relativePositionToJSON() produces (routes/comments.js). Unlike
// Tasks/History, this isn't gated to editors — commenting doesn't touch the
// document body, so a viewer can comment same as Google Docs' "Commenter".
// ---------------------------------------------------------------------------

let pendingCommentAnchor = null; // {anchorStart, anchorEnd, quotedText} from "+ Comment on Selection"

document.getElementById("commentsToggleBtn").addEventListener("click", () => {
  closeAiPanel();
  document.getElementById("sharePanel").hidden = true;
  document.getElementById("tasksPanel").hidden = true;
  document.getElementById("insightsPanel").hidden = true;
  document.getElementById("historyPanel").hidden = true;
  const panel = document.getElementById("commentsPanel");
  panel.hidden = !panel.hidden;
  if (!panel.hidden) loadComments();
});

document.getElementById("commentsPanelClose").addEventListener("click", () => {
  document.getElementById("commentsPanel").hidden = true;
});

document.getElementById("commentFromSelectionBtn").addEventListener("click", () => {
  const errEl = document.getElementById("commentError");
  errEl.textContent = "";
  const range = quillEditor?.getSelection();
  if (!range || range.length === 0) {
    errEl.textContent = "Select some text in the document first.";
    return;
  }
  const ytext = ydoc.getText("content");
  const startRel = Y.createRelativePositionFromTypeIndex(ytext, range.index);
  const endRel = Y.createRelativePositionFromTypeIndex(ytext, range.index + range.length);
  pendingCommentAnchor = {
    anchorStart: Y.relativePositionToJSON(startRel),
    anchorEnd: Y.relativePositionToJSON(endRel),
    quotedText: quillEditor.getText(range.index, range.length).trim()
  };
  document.getElementById("commentSelectedText").textContent = `"${pendingCommentAnchor.quotedText}"`;
  document.getElementById("commentText").value = "";
  document.getElementById("commentCreateForm").hidden = false;
});

document.getElementById("commentCreateCancelBtn").addEventListener("click", () => {
  document.getElementById("commentCreateForm").hidden = true;
  pendingCommentAnchor = null;
});

document.getElementById("commentCreateConfirmBtn").addEventListener("click", async () => {
  const errEl = document.getElementById("commentError");
  errEl.textContent = "";
  const text = document.getElementById("commentText").value.trim();
  if (!pendingCommentAnchor || !text) return;
  try {
    await api(`/api/documents/${currentDoc.id}/comments`, {
      method: "POST",
      body: JSON.stringify({ text, ...pendingCommentAnchor })
    });
    pendingCommentAnchor = null;
    document.getElementById("commentCreateForm").hidden = true;
    await loadComments();
  } catch (err) {
    errEl.textContent = err.message;
  }
});

async function loadComments() {
  const errEl = document.getElementById("commentError");
  errEl.textContent = "";
  let threads;
  try {
    threads = await api(`/api/documents/${currentDoc.id}/comments`);
  } catch (err) {
    errEl.textContent = err.message;
    return;
  }
  renderCommentList(threads);
}

function highlightMentions(text) {
  return escapeHtml(text).replace(/@(\w+)/g, '<span class="mention">@$1</span>');
}

// Resolves a stored relative-position anchor back to a live range in the
// CURRENT document, or null if that text was deleted since the comment was
// made (the UI then falls back to the stored quotedText snapshot).
function resolveAnchorText(thread) {
  try {
    const startRel = Y.createRelativePositionFromJSON(thread.anchorStart);
    const endRel = Y.createRelativePositionFromJSON(thread.anchorEnd);
    const startAbs = Y.createAbsolutePositionFromRelativePosition(startRel, ydoc);
    const endAbs = Y.createAbsolutePositionFromRelativePosition(endRel, ydoc);
    if (!startAbs || !endAbs || startAbs.index >= endAbs.index) return null;
    return { index: startAbs.index, length: endAbs.index - startAbs.index };
  } catch {
    return null;
  }
}

function renderCommentList(threads) {
  const listEl = document.getElementById("commentList");
  if (threads.length === 0) {
    listEl.innerHTML = `<li style="opacity:.6; border:none; padding:0.25rem 0;">No comments yet — select text above to start one.</li>`;
    return;
  }

  listEl.innerHTML = threads
    .map((t) => {
      const live = resolveAnchorText(t);
      const quoted = live ? quillEditor.getText(live.index, live.length).trim() : t.quotedText;
      const canDelete = t.authorId === currentUser.id || currentDoc.myRole === "owner";
      return `
      <li class="comment-item ${t.resolved ? "resolved" : ""}" data-thread-id="${t.id}">
        <p class="comment-quoted">"${escapeHtml(quoted || t.quotedText)}"${live ? "" : " <em>(original text no longer found)</em>"}</p>
        <div class="comment-header">
          <span class="comment-author">${escapeHtml(t.authorName || "unknown")}</span>
          <span class="comment-time">${timeAgo(t.createdAt)}</span>
        </div>
        <div class="comment-body">${highlightMentions(t.text)}</div>
        <div class="comment-actions">
          ${live ? `<button class="ghost comment-jump-btn" type="button">Jump to</button>` : ""}
          <button class="ghost comment-resolve-btn" type="button">${t.resolved ? "Reopen" : "Resolve"}</button>
          ${canDelete ? `<button class="comment-delete-btn" type="button" title="Delete thread">${ICON_CLOSE}</button>` : ""}
        </div>
        ${
          t.replies.length
            ? `<ul class="comment-replies">${t.replies
                .map(
                  (r) =>
                    `<li class="comment-reply"><span class="comment-author">${escapeHtml(r.authorName || "unknown")}</span> ${highlightMentions(r.text)}</li>`
                )
                .join("")}</ul>`
            : ""
        }
        <form class="comment-reply-form">
          <input type="text" placeholder="Reply… (@username to mention)" />
          <button type="submit" class="ghost">Reply</button>
        </form>
      </li>`;
    })
    .join("");

  listEl.querySelectorAll(".comment-item").forEach((li) => {
    const threadId = li.dataset.threadId;
    const thread = threads.find((t) => t.id === threadId);
    const errEl = document.getElementById("commentError");

    li.querySelector(".comment-jump-btn")?.addEventListener("click", () => {
      const live = resolveAnchorText(thread);
      if (!live) return;
      quillEditor.setSelection(live.index, live.length, "user");
      quillEditor.focus();
    });

    li.querySelector(".comment-resolve-btn").addEventListener("click", async () => {
      errEl.textContent = "";
      try {
        await api(`/api/documents/${currentDoc.id}/comments/${threadId}`, {
          method: "PATCH",
          body: JSON.stringify({ resolved: !thread.resolved })
        });
        loadComments();
      } catch (err) {
        errEl.textContent = err.message;
      }
    });

    li.querySelector(".comment-delete-btn")?.addEventListener("click", async () => {
      errEl.textContent = "";
      try {
        await api(`/api/documents/${currentDoc.id}/comments/${threadId}`, { method: "DELETE" });
        loadComments();
      } catch (err) {
        errEl.textContent = err.message;
      }
    });

    li.querySelector(".comment-reply-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      errEl.textContent = "";
      const input = li.querySelector(".comment-reply-form input");
      const text = input.value.trim();
      if (!text) return;
      try {
        await api(`/api/documents/${currentDoc.id}/comments/${threadId}/replies`, {
          method: "POST",
          body: JSON.stringify({ text })
        });
        loadComments();
      } catch (err) {
        errEl.textContent = err.message;
      }
    });
  });
}

// ---------------------------------------------------------------------------
// AI panel (Summarize / Fix grammar) — backed by Gemini, see services/ai.js
// ---------------------------------------------------------------------------

function closeAiPanel() {
  document.getElementById("aiPanel").hidden = true;
  document.getElementById("aiPanelActions").hidden = true;
  document.getElementById("aiError").textContent = "";
}

document.getElementById("aiPanelClose").addEventListener("click", closeAiPanel);

async function runAiAction(kind) {
  document.getElementById("sharePanel").hidden = true;
  document.getElementById("tasksPanel").hidden = true;
  document.getElementById("insightsPanel").hidden = true;
  document.getElementById("historyPanel").hidden = true;
  document.getElementById("commentsPanel").hidden = true;
  const panel = document.getElementById("aiPanel");
  const body = document.getElementById("aiPanelBody");
  const actions = document.getElementById("aiPanelActions");
  const errEl = document.getElementById("aiError");
  const title = document.getElementById("aiPanelTitle");

  title.textContent = kind === "summarize" ? "Summary" : "Grammar Suggestion";
  panel.hidden = false;
  actions.hidden = true;
  errEl.textContent = "";
  body.innerHTML = `<span class="spinner"></span>Thinking…`;

  const text = ydoc.getText("content").toString();
  try {
    const result = await api(`/api/ai/${currentDoc.id}/${kind === "summarize" ? "summarize" : "grammar"}`, {
      method: "POST",
      body: JSON.stringify({ text })
    });
    if (kind === "summarize") {
      body.textContent = result.summary;
    } else {
      body.textContent = result.corrected;
      actions.hidden = false;
      document.getElementById("aiApplyBtn").onclick = () => {
        applyTextToYText(ydoc.getText("content"), result.corrected);
        closeAiPanel();
      };
      document.getElementById("aiDiscardBtn").onclick = closeAiPanel;
    }
  } catch (err) {
    body.textContent = "";
    errEl.textContent = err.message;
  }
}

document.getElementById("summarizeBtn").addEventListener("click", () => runAiAction("summarize"));
document.getElementById("grammarBtn").addEventListener("click", () => runAiAction("grammar"));

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function boot() {
  try {
    serverConfig = await fetch("/api/config").then((r) => r.json());
  } catch {
    serverConfig = { googleClientId: null, aiEnabled: false };
  }
  initGoogleSignIn();

  if (token && currentUser) {
    route(); // honors a direct /doc/<id> link, otherwise falls back to the dashboard
  } else {
    showView("auth");
  }
}

boot();
