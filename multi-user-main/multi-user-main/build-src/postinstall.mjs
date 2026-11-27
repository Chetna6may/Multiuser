// Runs after `npm install`. Rebuilds public/vendor/*.bundle.* from
// build-src/ so local development picks up changes automatically.
//
// This must NEVER fail the install. `esbuild` is a devDependency, and a lot
// of hosting platforms (Render, Railway, Heroku, `npm ci --omit=dev`, etc.)
// skip devDependencies in a production install — if this script threw on a
// missing `esbuild`, that would take down the entire deployment, not just
// the collaborative editor. The already-committed public/vendor/*.bundle.*
// files are the real safety net: if the rebuild can't run, the app just
// serves those pre-built ones instead.
import { execSync } from "child_process";

try {
  execSync("npm run build:collab && npm run build:collab-css", { stdio: "inherit" });
} catch {
  console.warn(
    "[postinstall] Skipped rebuilding public/vendor/*.bundle.* (esbuild not installed — " +
    "expected in a production install). The app will use the bundles already committed to the repo."
  );
}
