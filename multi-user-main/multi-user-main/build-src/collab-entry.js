// Bundled at build time (see package.json "build:collab") into
// public/vendor/collab.bundle.js so the browser never has to reach an
// external CDN (esm.sh) just to load these — one less thing that can
// silently take down the whole app if a network/firewall blocks that request.
import * as Y from "yjs";
import { WebsocketProvider } from "y-websocket";
import Quill from "quill";
import { QuillBinding } from "y-quill";
import QuillCursors from "quill-cursors";
import { jsPDF } from "jspdf";
import { deltaToBlocks } from "../deltaToBlocks.js";

// Registered once here so every consumer of this bundle already has the
// "cursors" module available when it constructs a Quill instance.
Quill.register("modules/cursors", QuillCursors);

export { Y, WebsocketProvider, Quill, QuillBinding, jsPDF, deltaToBlocks };
