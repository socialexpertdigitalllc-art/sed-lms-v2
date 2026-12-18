# LMS MCP: connect Claude to the LMS

**Date:** 2026-11-19
**Status:** Design for the operator's approval. Every open choice was decided by the operator or is marked "my call".

## Why

The operator uses Claude Code, and one other admin uses Claude. Both want Claude to
connect to the LMS, read any of its data, and make changes in it, without opening the
dashboard. Only Tech department staff will use this. Today that is the two of them. Later
it may be anyone else in Tech who is given the permission.

SED AI, the in-app assistant, already reads some of the data and makes changes. This is
not a replacement for it. It is a door for Claude, built on the same engine.

## Decisions made with the operator

| Question | Decision |
|---|---|
| Who may connect | Only accounts holding a new permission, **`mcp.access` ("Connect Claude (MCP)")**. |
| Who may hold that permission | Only members of the **Tech** department. A person outside Tech can never hold it, and anyone who leaves Tech loses access straight away. |
| How Claude signs in | It signs in with an LMS account (the operator said "Claude should just log in from an account that has the permission"). |
| How much Claude can do | **Every permission and full control of the LMS**, whoever signed in. |
| How full control is achieved | **Option B: a dedicated "Claude" account in the Admin department.** A person signs in to prove they are allowed. Claude then works through that account, which has every permission. |
| Whose name goes on what Claude creates | **The person who asked**, by default. Claude may name someone else, such as the real sales agent. See "On behalf of the person" below. |
| Human approval inside the LMS for risky changes | **None.** Full control, as asked. The safety net is undo on actions plus a saved copy of every row Claude changes or deletes (see Audit). |

The operator knowingly accepted two consequences:

- Anyone given `mcp.access` later gets full control of the LMS through Claude, even if
  their own account is more limited.
- Nothing on the server stops Claude before a destructive change. Claude Code's per-tool
  prompt is the only check, and this workspace runs with prompts switched off.

## Approaches considered

- **A. Claude acts as the signed-in person, with every permission switched on.** Changes
  would show under the person's own name. This needs a change to the database's two
  permission checks (`has_permission()`, `is_admin()`, used by about 70 RLS policies), so
  that only Claude's sessions get all-access. Not chosen: it is riskier to the existing
  permission system.
- **B. A dedicated Claude account (chosen).** No change to the permission system. The
  Claude account is a normal member of the Admin department, so every existing check
  passes. Downsides the operator accepted: changes are made by "Claude (MCP)", so the
  person who asked is recorded separately (see Audit), and one all-powerful account exists.
- **C. A raw database master key.** Ruled out as the way changes are made. It skips the
  activity log, notifications, duplicate guards and undo, and a leaked key exposes
  everything. Direct table access survives only as the audited escape hatch below.

## Goals

1. Claude Code and the Claude app (claude.ai or Desktop custom connectors) connect to
   `https://lms.sedsolutions.online/api/mcp` and sign in through the browser with an LMS
   login.
2. Claude can read any row of any business table, except secret columns.
3. Claude can make any change: through SED AI's actions where one exists (checked, logged,
   undoable), and through a direct table-write tool where none does.
4. Every tool call is traceable to the person who asked.
5. A connection stops working as soon as its person loses `mcp.access`, leaves Tech, or is
   deactivated, or when it is revoked.

## Non-goals

- No changes to SED AI's chat, its phone channels, or its permission modes.
- Not for staff outside Tech, and not a public API.
- Tools only: no MCP prompts or resources, and no push notifications to Claude.
- No file downloads from Supabase Storage in v1 (receipt PDFs, uploads). Claude gets the
  record and its app link.

## Anti-goals (a failure even if everything else works)

- A token keeps working after its person loses the permission or leaves Tech.
- Mailbox passwords, AI or provider credentials, the Google refresh token, form access
  keys or website API keys ever leave the server.
- A change happens that cannot be traced to the person who asked for it.
- Normal browser logins, or the permissions of any existing user, change in any way.

## Constraints found in the code

- **Build from `origin/main`.**
  - Hostinger builds from `main` on every push (`docs/sops/scaling-and-load-balancing.md`).
  - `origin/main` is 47 commits ahead of the local `main`, and has 11 commits that
    `feat/aurora-template` lacks.
  - Migrations 0097–0101 already exist there, so this design's migration takes the next
    free number at build time (currently `0108_mcp.sql`).
  - Facts below were re-checked against `origin/main`.
- **Next.js 16.4.2** (read `node_modules/next/dist/docs/` before writing code, per
  AGENTS.md), on Hostinger managed Node.js. This is **one process**, built from GitHub. The
  MCP endpoint must therefore be stateless: no in-memory sessions that a restart would lose.
- **Supabase** project `sed-lms-v2` (`ikuvbxjkoojtgekapbul`). It has 97 public tables, with
  RLS everywhere through `has_permission(key)` and `is_admin()` (Admin department, slug
  `admin`).
- **Permissions** come from department grants plus per-user overrides (`lib/permissions/`).
  The catalog is static in `lib/permissions/constants.ts` and mirrored in the `permissions`
  table. Permissions are granted in three places: `app/api/admin/departments/[id]/permissions`,
  `app/api/admin/users/[id]/overrides`, and SED AI's admin action
  (`lib/assistant/actions/defs/admin.ts`).
- **Departments today:** Tech has 2 members, both also in Admin. The Admin department holds
  every permission (101 keys).
- **Acting as someone outside the browser** already exists: `actAs(userId, fn)` in
  `lib/auth/actAs.ts` mints a session for that person through a one-time magic-link token
  (no email is sent). It runs `fn` with that person's RLS client, then signs that one
  session out.
- **SED AI's engine** is reusable as-is:
  - The read tools are in `lib/assistant/tools/` (pipeline summary, lead search and details,
    follow-ups, team performance and activity, tickets, pre-leads).
  - The action framework is in `lib/assistant/actions/`. It has 56 actions with
    `prepareAction`, `confirmAction`, `undoAction`, `describeAction` and `searchRefs`.
  - Actions make their change by calling the app's own route handlers in-process
    (`invoke.ts`), so permission checks, RLS, notifications and `activity_log` writes
    happen exactly as in the UI.
  - Proposals live in `assistant_actions`. Its `source` column has a check constraint
    (chat, telegram, whatsapp, rule, suggestion, recipe, scheduler) that needs `mcp` added.
- **Middleware** (`lib/supabase/middleware.ts`) redirects every request without a session
  to `/login`. The MCP endpoint and the OAuth and discovery routes must go on its public
  list, and they authenticate themselves.
- **Secret columns** found in the schema:
  - `company_mailboxes.encrypted_password`
  - `ai_providers.encrypted_credentials`
  - `email_verify_providers.encrypted_credentials`
  - `image_hosts.encrypted_credentials`
  - `google_connection.encrypted_refresh_token`
  - `form_endpoints.access_key`
  - `website_settings.api_key`, `website_settings.revalidate_secret`
  - `push_subscriptions.p256dh`, `push_subscriptions.auth`, `push_subscriptions.endpoint`
  - `contract_placeholders.token`
  - `assistant_link_codes.code` (one-time phone-linking codes)
  - the MCP's own token tables (below)

## Architecture

```
Claude Code / Claude app
   │ 1. POST /api/mcp (no token) ──▶ 401 + WWW-Authenticate: resource_metadata=…
   │ 2. discovery: /.well-known/oauth-protected-resource[/api/mcp]
   │               /.well-known/oauth-authorization-server
   │ 3. client registration (CIMD or DCR) ──▶ /api/mcp/oauth/register
   │ 4. browser ──▶ /mcp/connect  (normal LMS login if needed; consent page)
   │                 gate: mcp.access AND member of Tech AND active
   │ 5. code + PKCE ──▶ /api/mcp/oauth/token ──▶ access token (1 h) + refresh token (30 d)
   │ 6. POST /api/mcp  Authorization: Bearer <token>
   ▼
/api/mcp route handler (stateless Streamable HTTP, JSON responses)
   ├─ token → person; re-check the gate (cached ≤ 60 s)
   ├─ write an mcp_audit row (person, tool, args, outcome, duration)
   └─ run the tool AS the Claude account (cached actAs session)
         ├─ reads:   SED AI read tools · table reader · read-only SQL
         └─ changes: SED AI actions (prepare → confirm → undo) · direct table writes
```

### 1. The permission

- Add `{ key: "mcp.access", name: "Connect Claude (MCP)", category: "assistant",
  is_sensitive: true }` to `PERMISSIONS`, and insert it into the `permissions` table in the
  migration.
- **The Tech rule is enforced in the database**, so no screen or code path can get around
  it. Triggers on `user_permission_overrides` and `department_permissions` reject granting
  `mcp.access` unless the user is in the Tech department, or the department is Tech. The
  three grant paths should also show a friendly error before the trigger fires.
- **The rule is enforced again at runtime.** "Allowed" means: has `mcp.access` AND is a
  current member of Tech AND the account is active and not banned. Leaving Tech therefore
  cuts access even though no override row changed.
- **Granting it:** the permission is not added to the Tech department as a whole, so a new
  Tech hire does not get it automatically. The operator grants it per person in the
  existing admin screen (user overrides) to the two current Tech members.

### 2. The Claude account

- A real Supabase auth user with profile name **"Claude (MCP)"**, a member of the
  **Admin department only**. That gives it every permission and passes `is_admin()`.
- It never logs in with a password: the password is random and thrown away. `actAs` needs
  an email to mint sessions, so it uses a non-deliverable address on a domain the operator
  controls. My call: `claude-mcp@lms.sedsolutions.online`. No email is ever sent to it.
- It is created by a one-off script (`scripts/create-claude-account.mjs`, service role).
  The script is idempotent and prints the id. The app finds the account by that email and
  caches the id.
- **Hide it from people lists.** Add `profiles.is_system boolean default false`, set to
  true for this account. Exclude system profiles from assignee and agent pickers,
  leaderboards, team-performance and by-agent analytics, and SED AI's people lookups. The
  builder enumerates the call sites. The admin Users screen still shows it, labelled as a
  system account, so it can be deactivated in an emergency. Deactivating it stops every
  Claude connection at once.
- **Session reuse:** today `actAs` mints and signs out a session on every call. Add a
  cached variant for the Claude account that keeps one session per process until about
  5 minutes before it expires. Otherwise every tool call costs two extra round-trips to the
  auth server.

### 3. Sign-in (OAuth 2.1 authorization server inside the app)

Built to the MCP authorization spec 2025-11-25, which is what Claude Code and the Claude app
implement.

- **Resource URI:** `https://lms.sedsolutions.online/api/mcp`. Use it identically
  everywhere, with no trailing slash. It is built from `APP_PUBLIC_URL`.
- **Discovery:**
  - Serve Protected Resource Metadata (RFC 9728) at both
    `/.well-known/oauth-protected-resource/api/mcp` and
    `/.well-known/oauth-protected-resource`.
  - Serve Authorization Server Metadata (RFC 8414) at
    `/.well-known/oauth-authorization-server`. It must list
    `code_challenge_methods_supported: ["S256"]`, because clients refuse to continue
    without it. It also lists `client_id_metadata_document_supported: true` and a
    `registration_endpoint`.
  - A 401 from `/api/mcp` carries `WWW-Authenticate: Bearer resource_metadata="…"`.
- **Client registration:** support all three ways Claude clients register.
  1. Client ID Metadata Documents: the client id is an https URL, and the server fetches
     and validates the JSON. This is likely what the Claude app's "Use Claude's published
     identity" option uses.
  2. Dynamic Client Registration (RFC 7591) at `POST /api/mcp/oauth/register`.
  3. Pre-registered clients, through Claude Code's `--client-id`.
- **Redirect URI allowlist** (my call, to stop a look-alike site from using registration to
  phish a Tech user):
  - `http://localhost:<any port>/callback` and `http://127.0.0.1:<any port>/callback`
    (Claude Code)
  - `https://claude.ai/api/mcp/auth_callback` (Claude app)
  - `https://claude.com/api/mcp/auth_callback` (in case it is used)

  Anything else is refused at registration. Matching is exact, except for the loopback port.
- **Consent page `/mcp/connect`** is an app page behind the normal LMS login. It shows
  "Claude wants full control of SED LMS. Signed in as {name}." with Allow and Deny buttons,
  and explains that changes are made as Claude (MCP) on the person's behalf. People who
  fail the gate see why ("You need the Connect Claude (MCP) permission, which only Tech
  members can have") and get no code.
- **Codes and tokens:**
  - Authorization codes last 5 minutes and work once. They are bound to the client,
    redirect URI, PKCE challenge and `resource`.
  - Access tokens are opaque, 32 random bytes, and last 1 hour.
  - Refresh tokens last 30 days and rotate on each use. Reusing an old refresh token
    revokes the whole connection.
  - Only SHA-256 hashes are stored.
  - Tokens are accepted only in the `Authorization` header, and only for this resource.
- **Every token use re-checks the gate.** The refresh grant re-checks it with no cache, and
  MCP requests re-check it with a cache of up to 60 seconds.
- **Managing connections:**
  - The Account page gets a "Claude connections" section listing client name, created
    date, last used date and a Revoke button.
  - People with `admin.users.edit` see and revoke everyone's connections on the admin user
    page.

### 4. The MCP endpoint

- `app/api/mcp/route.ts`, using the official TypeScript SDK (`@modelcontextprotocol/sdk`,
  a new dependency) with its web-standard Streamable HTTP transport.
- **Stateless:** POST only, returning JSON. GET returns 405. There is no session id.
- It validates `Origin` when present and rejects unsupported `MCP-Protocol-Version`
  headers with 400, per the spec.
- Results are capped like SED AI's (60,000 characters), with a clear note to ask for a
  narrower slice when the cap is hit.
- Errors come back as tool results in words, never as stack traces.

### 5. Tools

**Reading**

| Tool | What it does |
|---|---|
| SED AI read tools, re-exposed as-is | `pipeline_summary`, `breakdown_leads`, `search_leads`, `lead_details`, `analyze_follow_ups`, `team_performance`, `team_activity`, `tickets_overview`, `pre_leads_overview`, `calculate`, plus `describe_data` / `query_data` on `main` (about 40 curated datasets with grouping and metrics; secret columns are blocked by `SECRET_COLUMN` in `lib/assistant/tools/catalog.ts`). Run with the Claude account's context. Claude should prefer these, and use the table tools below for anything they don't cover. |
| `list_tables` | Every public table with its approximate row count and a one-line purpose where known. |
| `describe_table` | Columns, types, nullability, foreign keys. Secret columns are listed as redacted. |
| `query_table` | Structured read of one table: select columns; filters such as eq, neq, gt, gte, lt, lte, like, ilike, in, is null; order; limit (max 500); offset. Uses the service role, and secret columns are always stripped. |
| `run_sql` | Read-only SQL for joins and aggregates. Runs through a `SECURITY DEFINER` function in a read-only transaction with a statement timeout of about 10 seconds and a 1,000-row cap. It runs as a dedicated role that has no SELECT on secret columns or the MCP token tables, and no access to the `auth` or `storage` schemas. |
| `find_records` | SED AI's name-to-id lookup across 24 record kinds. |

**Changing**

| Tool | What it does |
|---|---|
| `list_actions` | SED AI's catalogue, grouped. **Actions marked `selfOnly` run as the person who asked, with their own permissions, not as the Claude account** (my call). These are `email.send`, `import.sheet`, `rule.create`, `feedback.submit`, and the person's own reminders, notifications and tags. They belong to a person (their mailbox, their rules), so running them as the bot would be wrong, and they need no extra power. This uses plain `actAs(person)`. |
| `describe_action` | Fields, which are required, allowed values and help text. |
| `prepare_action` | Validates and resolves names, then returns what is missing or a preview of the change (fields, changes, warnings, confirm phrase for critical actions). Stores the proposal with `source = 'mcp'`. |
| `confirm_action` | Runs a prepared proposal as the Claude account. Critical actions need their confirm phrase passed back. Returns the result, an app link and the undo window. |
| `undo_action` | Undoes a confirmed action while its undo window is open. |
| `write_table` | The escape hatch for anything no action covers: insert, update or delete rows in any public table through the service role. Update and delete require a filter. A call that would touch more than 25 rows is refused unless `confirm_many: true` is passed. Returns the rows before and after. The MCP's own tables and the `auth` and `storage` schemas are off-limits. Secret columns can be written (for example, setting a new mailbox password) but are never returned. The tool description tells Claude to prefer actions, because this tool skips notifications, validation and undo. |

**SED AI's per-action admin switches** (`assistant_action_settings`: turned off, or
"require approval") **do not apply to Claude** (my call). They govern SED AI, the operator
asked for full control, and the only people who can connect are the admins who set those
switches. The bypass is implemented only on the MCP's own path into `prepareAction` and
`confirmAction`, as an explicit option the MCP passes. SED AI's behaviour for its users does
not change.

**On behalf of the person (decided by the operator).**

- Every field whose default is "the person asking" defaults to the **Tech member who asked
  Claude**, not the Claude account. Examples: a new lead's `agent` and `closed_by`
  (`lib/assistant/actions/defs/leads.ts`), and a contract's signer and sending mailbox
  (`lib/contracts/`).
- Claude may still name someone else in those fields.
- Leads made through Claude count in that person's numbers, and contracts go out with
  their signature from their mailbox.
- How to do it: the MCP sets `ActionContext.ownerId` and `ExecInfo.requesterId` to the
  person. The approval flow already uses these for "whose action this is". Defaults and
  executors that read `ctx.userId` as "the person asking" switch to
  `ctx.ownerId ?? ctx.userId`. For SED AI's existing users, `ownerId` is unset, so nothing
  changes.
- The builder enumerates every such default and executor. That includes route handlers
  that stamp `auth.uid()` as the owner or sender: those need the person passed explicitly
  in the request body, as an "on behalf of" value that only the MCP path may set.

**No server-side approval (decided by the operator).** The tool annotations mark reads as
`readOnlyHint`, and `write_table`, `confirm_action` and `undo_action` as `destructiveHint`.
Claude clients use these to prompt before a change when prompts are on. Nothing beyond that
blocks a change. Recovery relies on undo and the audit's before-copies.

### 6. Audit

- **`mcp_audit` table**, one row per tool call:
  - the person (`user_id`) and the connection (`token_id`)
  - the tool and its arguments, with secret values masked
  - ok or error, a short summary, the duration and the time
  - the affected table and ids for `write_table`, or the `assistant_actions.id` for actions
  - for `write_table`, the **full rows before the change** (secret columns masked), so a
    deleted or overwritten row can be restored by hand. This is the recovery path the
    operator chose instead of server-side approval.
- **`activity_log`** (my call: the cheap version).
  - Actions already write their own entries through the app's route handlers, as the
    Claude account. Those 160-odd writers are left untouched.
  - The MCP adds **one extra entry per confirmed action**: `action = 'mcp.action'`, with
    `new_value` holding the action key, the `assistant_actions` id and `requested_by` (the
    person's id and name).
  - `write_table` writes one entry per call: `action = 'mcp.write_table'`, the table, ids,
    the old and new values, and `requested_by`.
  - Together with `mcp_audit`, that traces every change to the person who asked.
- People with `admin.logs.view` can read `mcp_audit` through a simple list on the admin
  page. My call: one table view, filtered by person and tool.

### 7. Data model (migration `0108_mcp.sql`, or the next free number)

- `permissions`: insert `mcp.access`.
- `profiles.is_system boolean not null default false`.
- `assistant_actions.source` check constraint: add `'mcp'`.
- `mcp_clients`: client_id, kind (cimd, dcr, preregistered), name, redirect_uris, created_at,
  last_used_at.
- `mcp_auth_codes`: code hash, client_id, user_id, redirect_uri, code_challenge, resource,
  expires_at, used_at.
- `mcp_tokens`: id, user_id, client_id, access hash, refresh hash, access_expires_at,
  refresh_expires_at, created_at, last_used_at, revoked_at, and a family id for refresh
  rotation.
- `mcp_audit`: as above.
- Triggers for the Tech rule on `user_permission_overrides` and `department_permissions`.
- The read-only SQL function and its role, with column-level grants that exclude secrets.
- RLS on every new table: no access through the anon or authenticated keys except a
  person's own `mcp_tokens` rows (for the Account page list) and admin reads. The route
  handlers use the service role.

## Testing

- Unit tests (vitest), in the style of the repo's existing `tests/`:
  - PKCE verification, code reuse, expiry and a wrong redirect URI.
  - Refresh rotation and reuse detection.
  - The gate: no permission, not in Tech, deactivated, and revoked each refuse.
  - Redirect URI allowlist and CIMD document validation.
  - Secret redaction in `query_table` and `describe_table`.
  - `write_table` guards: no filter, too many rows, forbidden tables.
- The triggers are tested against a local or branch database. Granting `mcp.access` to a
  non-Tech user or department fails.
- End-to-end on the deployed site:
  - `claude mcp add --transport http lms https://lms.sedsolutions.online/api/mcp`, then
    `/mcp`, sign in, read a lead, prepare, confirm and undo a harmless action, and check
    the audit rows.
  - Then the same through a claude.ai custom connector.

## Rollout

1. Apply migration `0108_mcp.sql` (or the next free number) to the Supabase project.
2. Deploy, which is a Hostinger build from GitHub. `APP_PUBLIC_URL` must be set (it already
   is for the phone channels).
3. Run `scripts/create-claude-account.mjs` once.
4. The operator grants `mcp.access` to the two Tech members in Admin, then Users, then
   Overrides.
5. Each of them runs `claude mcp add --transport http lms
   https://lms.sedsolutions.online/api/mcp`, then `/mcp`, and signs in. The other admin
   adds it in the Claude app under Settings, then Connectors, then Add custom connector.
6. A short runbook in `docs/sops/` covers connecting, revoking, emergency shutoff
   (deactivate the Claude account) and reading the audit.

## Left to the builder

- Exact tool names and descriptions, and how the SED AI read tools are adapted to the MCP
  SDK's tool shape.
- Which call sites need the `is_system` filter.
- The column list for the read-only SQL role, kept in step with the secret-column list.
- Whether discovery routes live under `app/.well-known/…` route handlers or a rewrite.
- Branching: the current checkout (`feat/aurora-template`) has unrelated uncommitted work.
  Build on a fresh branch from the branch Hostinger deploys from.
