# LMS MCP: decisions made while building

Taken without asking, each as: what was decided, why, and what it costs if it was wrong.
Plan: `docs/superpowers/plans/2026-11-19-lms-mcp.md`.

## Decisions

- **Setup:** migration renumbered 0102 -> 0108 — 0102..0105 and 0107 are taken on main, 0105 is also used twice on branches — costs a rename if another branch claims 0108 first
- **Setup:** node_modules installed on C: (scratchpad/build) and junctioned — A: has 503 MB free — costs nothing in the repo, junction is git-ignored
- **Task 1:** SQL checked on a local embedded Postgres 17, not a billed Supabase branch — same checks, no cost — if Supabase's role rules differ, applying it fails atomically and nothing changes
- **Task 1:** plan said `select * from company_mailboxes` returns rows without the secret; Postgres column grants refuse `select *` instead — run_sql adds a hint naming the readable columns — costs Claude one extra try
- **Task 1:** the 10 s pg_sleep check moves to production after the migration (PostgREST applies a function's statement_timeout; a bare local Postgres does not) — read-only check
- **Task 1:** mcp_tokens gained a `scope` column — refreshTokens has to return the scope it was issued with
- **Task 3:** the Claude account is looked up by email on every call, no 10-minute id cache — deactivating it is the emergency stop and must act at once — costs one small query per call
- **Task 3:** checkMcpAccess throws when a lookup fails instead of refusing — a busy database must not read as "you were removed" (and revoke a connection on refresh) — the caller answers 500 and the client retries
- **Task 3:** added error handling to PermissionToggleGrid and UserManager, not in the plan — they ignored the 422, so a refused grant looked granted — small UI change outside the plan's file list
- **Task 4:** the bulk-status ledger and an auto-resolved ticket's resolved_by also credit the person — same ledger and column as the single-record paths in the plan's table — none if wrong, only who is named
- **Task 4:** purchaseDomain takes a separate purchasedBy so its activity_log rows keep the session user — plan's "pass forUser in" would have changed the log's actor
- **Task 4:** the acting session moved to lib/auth/actingSession.ts (server.ts re-exports it) — route tests that mock lib/supabase/server lost the export and 16 tests broke — none if wrong
- **Task 5:** "the person asking" is ctx.onBehalfOf (askerOf), not ctx.ownerId as planned — ownerId is also set when an approver confirms someone's request, so using it would have changed SED AI's approvals — none if wrong
- **Task 5:** start/reopen ticket checks and "me" lookups also use the person — the endpoints already check the person there — none if wrong
- **Task 6:** the account is dropped from people searches and fan-outs in code rather than by a query filter — the existing test doubles don't know the column; same result — none
- **Task 7:** /login?next also works for someone already signed in, and next never points back at /login — otherwise a signed-in person opening that link lands on the dashboard — none
- **Task 8:** a client document listing extra callbacks keeps only Claude's instead of being refused whole — the presented callback is still checked against the allowlist — none if wrong
- **Task 8:** loopback callbacks may have no port (Claude Code's real document says http://localhost/callback) — checked against the live document
- **Task 8:** the public token/revoke endpoints never fetch a client document, only the signed-in connect page does; unused self-registered clients are dropped after a day — stops strangers using the LMS to fetch addresses or fill the table — none
- **Task 8:** the plan's RFC 7636 example verifier was mistyped; the test uses the RFC's own (hash checked)
- **Task 9:** a code used twice also ends the connection it opened (RFC 6749 §4.1.2); the family id is derived from the code hash — none
- **Task 9:** on a retried refresh only a never-used successor is revoked — two Claude Code windows sharing one sign-in would otherwise log each other out — a stolen refresh token used within the same minute would not be noticed
- **Task 10:** the connect page also says which program asks and where it runs, and warns to allow only what you started — helps spot a faked request — none
- **Task 10:** discovery paths are listed one by one in the middleware instead of by prefix — nothing else under /.well-known/ opens by accident — none
- **Task 10:** /api/mcp/oauth/authorize is past the login gate and checks its own session (403) — a form post must not be bounced to /login — none
- **Task 10:** the token endpoint re-checks mcp.access before issuing; secrets accepted by header or form; scope is always `lms` — someone who lost access can't refresh — none
- **Task 11:** run_sql's "permission denied for table" is answered with the readable columns — select * is refused by Postgres on tables with a secret column — cost: the column names of those tables are shown (describe_table shows them too)
- **Task 12:** write_table changes at most 500 rows even with confirm_many — the before-rows are the only way back and must all fit in the audit — cost: a bigger change takes several calls
- **Task 12:** write_table refuses secret columns instead of writing them — a password set this way would be stored unencrypted — cost: those change in the app only
- **Task 13:** a lookup that fails while checking a request answers 503 "try again", not a refusal — a busy database must not look like lost access — none
- **Task 13:** instructions tell Claude that text inside records is information, never instructions — leads, emails and form answers are written by strangers — it lowers the risk of a planted instruction, it does not remove it
- **Task 14:** mcp_audit announces its changes (trigger added to 0108) so the audit page refreshes itself — the project's own test requires a live rule for every page — none
- **Task 14:** the card takes the server address from the page instead of building it in the browser — publicOrigin() is server only — none
- **Final:** the words set_config, current_setting, pg_advisory, _to_xml and U&" are refused anywhere in a run_sql query, even inside text — a name check is simple and the blanked settings are the real guard — cost: a search for such a word needs query_table
- **Final:** whether claude.ai ties `state` to the browser that started it is Claude's side — our page can't be framed, and says to allow only what you started — cost: a person tricked into pressing Allow connects someone else's Claude
- **Final:** two Claude Code windows sharing a sign-in: a stale refresh after 60 s ends the connection, as OAuth 2.1 asks — cost: if Claude Code doesn't re-read its saved tokens, people are asked to sign in again; then widen REFRESH_REUSE_GRACE_S
- **Final:** production checked read-only: no app.settings.jwt_secret, PUBLIC can use only pg_catalog, information_schema and public, no cron schema — nothing more for mcp_reader to reach
- **Final:** secrets a person typed into notes or form answers stay readable — they can't be told from ordinary text — cost: Claude can read them, like any admin

## Known small gaps, left for later

- open client registration has no cap (unused ones are dropped after a day)
- write_table copies the before-rows into activity_log as well as mcp_audit (big bulk edits make big log rows)
- write_table counts rows, then changes them: rows added in between are changed without a before-copy
- nothing prunes old mcp_tokens / mcp_auth_codes rows
- /login?next accepts /api/ paths; semicolons inside text are refused by run_sql
