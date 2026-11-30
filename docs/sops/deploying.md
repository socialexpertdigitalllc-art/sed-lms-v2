# Deploying the LMS to Hostinger

**Since 2026-11-29** `lms.sedsolutions.online` is a website on hosting account
`u447231526` with website type "custom" (`other`), **not linked to GitHub**:
a push to `main` no longer deploys. The app still runs on Hostinger's managed
Node.js build system (`domains/lms.sedsolutions.online/hbuilds/current/nodejs`,
Node 22, started by Passenger from `public_html/.htaccess`).

Deploys go through the Hostinger API (the Hostinger connector, or the API with
a token). Each one uploads the source as an archive; Hostinger installs the
dependencies, runs `npm run build` and switches the site over when the build
succeeds. A failed build leaves the running version live.

## Steps

1. **Check the code.** Clean working tree, on the commit to ship (also pushed
   to `main` so GitHub stays the source of truth). `npx tsc --noEmit`,
   `npx vitest run`, `npx next build` all pass.
2. **Package it.** Tracked files only (no `node_modules`, `.next`, `.env*`):

   ```bash
   git archive --format=zip -9 -o lms-<sha>.zip HEAD
   ```

3. **Upload it** into the site's `public_html`:
   - `hosting_files_generate-upload-url` (username `u447231526`, domain
     `lms.sedsolutions.online`) → `url`, `auth_key`, `rest_auth_key`
     (short-lived; never commit or paste them anywhere).
   - TUS upload: `POST {url}/lms-<sha>.zip?override=true` with `X-Auth`,
     `X-Auth-Rest`, `Tus-Resumable: 1.0.0`, `Upload-Length: <bytes>`,
     `Upload-Offset: 0` → 201; then `PATCH` the same URL with
     `Content-Type: application/offset+octet-stream`, `Upload-Offset: 0` and
     the bytes → 204, `Upload-Offset` equal to the size.
4. **Build it:** `hosting_nodejs_start-build` with
   `node_version 22`, `app_type next`, `root_directory .`,
   `output_directory .next`, `build_script build`, `package_manager npm`,
   `source_type archive`,
   `source_options { archive_path: "lms-<sha>.zip", message: "<what changed>" }`.
   (`hosting_nodejs_build-settings-from-archive` previews the same settings.)
5. **Watch it:** poll `hosting_get-deployment` with the domain and the returned
   build `uuid` (pass `fromLine` for new log lines) until the state is
   `completed` or `failed`. A failed build returns its log and an analysis.
6. **Verify:** the build id in `https://lms.sedsolutions.online/login`
   (`"b":"…"`) changes; `/login` and `/api/time` answer 200.

## The build host is old: keep the config plain JavaScript

Hostinger's build machine for this account has glibc < 2.29, so Next.js's
native compiler (SWC) cannot load there and it falls back to WebAssembly:
- Turbopack needs the native compiler, so `next build` fails at once and the
  build script's `next build --webpack` fallback does the real build (≈2 min).
- In WebAssembly mode Next.js cannot load a TypeScript config, so the config
  is `next.config.mjs` (plain JavaScript, no imports from `.ts` files).
  `tests/nextConfig.test.ts` guards both.

Reproduce Hostinger's build locally with `NEXT_TEST_WASM=1 npm run build`.

## Environment variables

Stored on Hostinger (`hosting_nodejs_list-environment-variables` shows the
keys, values masked) and loaded into both the build and the running app.
`hosting_nodejs_replace-environment-variables` replaces the WHOLE set — send
every variable, never the masked values — and `NEXT_PUBLIC_*` changes need a
new build.

## Going back to push-to-deploy

`hosting_deploy` with `git { repository: "socialexpertdigitalllc-art/sed-lms-v2",
branch: "main" }` and `type: "nodejs"` links the repository again (GitHub must
be connected in hPanel for this hosting account) and builds on every push.
Only do this if the owner wants the GitHub link back.
