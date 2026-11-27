# Base Dockerfile for all Node.js projects
#
# Node 22, not 18 — @google/genai, google-auth-library, gcp-metadata, and
# google-logging-utils (all pulled in for AI + Google Sign-In) declare
# engines >=20/>=22. package.json's own "engines" field says the same.
FROM node:22

# Set work directory
WORKDIR /app

# Copy the whole source tree BEFORE installing, not just package*.json.
# `postinstall` (build-src/postinstall.mjs) runs as part of `npm install`
# below and needs that file to already be on disk — a `COPY package*.json`
# + `RUN npm install` + `COPY . .` split (the usual layer-caching pattern)
# fails here with "Cannot find module build-src/postinstall.mjs", since
# postinstall would run before build-src/ was ever copied in. Losing that
# caching optimization is a fine trade for the app actually building.
COPY . .

# --omit=dev skips esbuild (a devDependency, only needed to rebuild
# public/vendor/*.bundle.* locally). That's intentional, not a gap: those
# bundle files are committed to the repo, and postinstall (which --omit=dev
# still runs) is written to skip its rebuild attempt gracefully when esbuild
# isn't there — see build-src/postinstall.mjs.
RUN npm install --omit=dev

# Expose default port. The app itself binds to process.env.PORT if set, so
# `docker run -e PORT=8080 -p 8080:8080 ...` works too.
EXPOSE 3000

# Set JWT_SECRET (required) and any of GOOGLE_CLIENT_ID / GEMINI_API_KEY
# (optional) at `docker run -e ...` time — see README.md.
CMD ["npm", "start"]
