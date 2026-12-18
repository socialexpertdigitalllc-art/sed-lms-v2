# Claude in the LMS (MCP)

Claude can be connected to the LMS to read everything in it and make changes.
The server is `https://lms.sedsolutions.online/api/mcp`. The design is in
`docs/superpowers/specs/2026-11-19-lms-mcp-design.md`.

## How it works

- A person connects Claude by signing in to the LMS with their own account and
  pressing Allow.
- Claude then works as the hidden **Claude (MCP)** account. It is in the Admin
  department and is given what Admin doesn't hold, so it has every permission
  except connecting Claude.
- What it creates is credited to the person who asked. The Activity Log shows
  Claude (MCP) as the actor, with `requested_by` naming the person.
- Email, reminders, notifications, feedback, lead tags, rules and sheet
  imports run as the person themselves, with the person's own permissions.
- The LMS asks for no approval. Claude's own permission prompt, the undo window
  and the saved before-rows are the safety net.
- Claude never sees passwords, keys, tokens or the MCP's own sign-in tables.

## Give someone access

1. They must be in the **Tech** department. The permission can't be granted to
   anyone else, or to a whole department other than Tech.
2. Admin → Users → the person → Overrides → **Connect Claude (MCP)** → grant.

Leaving Tech, losing the permission or being deactivated ends the access
within a minute.

## Connect

**Claude Code**

```bash
claude mcp add --transport http lms https://lms.sedsolutions.online/api/mcp
```

Then run `/mcp` in Claude Code, pick `lms`, sign in to the LMS and press Allow.
Add `--scope user` to have it in every project.

**Claude app (claude.ai or desktop)**

Settings → Connectors → Add custom connector. Paste
`https://lms.sedsolutions.online/api/mcp`, then Connect, sign in and press
Allow. Leave the client id and secret empty.

A connection lasts as long as it is used at least once every 30 days.

## See what Claude did

**Admin → Claude (MCP)** lists the latest 200 calls: who asked, which tool,
whether it worked. The `mcp_audit` table keeps all of them, with the arguments
(secrets masked) and, for direct table edits, the rows as they were.

## Undo

- A change made through an action: ask Claude to undo it while its undo time
  lasts (usually 10 minutes).
- A direct table edit (`write_table`) has no undo button. The rows as they were
  are in `mcp_audit.before_rows` and in the Activity Log. Ask Claude to put
  them back from there. Secret columns are left out of the saved rows, so a
  deleted row that held a password can't be fully restored.

## End a connection

- Your own: My account → Claude connections → Revoke.
- Someone else's: Admin → Users → the person → Claude connections → Revoke
  (needs the Edit users permission).

## Emergency stop

Admin → Users → **Claude (MCP)** → Deactivate. Every Claude connection stops
at the next call. Activate it again to resume.

## Set up the Claude account

Once per database, after migration `0108_mcp.sql`. It needs
`NEXT_PUBLIC_SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` in the environment:

```bash
node --env-file=.env.local scripts/create-claude-account.mjs
```

It can be run again: it only fixes what is missing. `MCP_CLAUDE_EMAIL` changes
the account's address, and has to be the same for the script and the app.

## When the database changes

- **A new table:** `run_sql` can't read it until this has run on the database
  (the other tools can at once):

  ```sql
  select public.mcp_refresh_reader_grants();
  ```

- **A new column holding a secret** whose name doesn't give it away: add it to
  `EXTRA_SECRET_COLUMNS` in `lib/mcp/secrets.ts` **and** to the same list in
  `mcp_refresh_reader_grants()` (a new migration), then run the line above.
- **A new permission** that Admin doesn't get: run the account script again
  (above), or Claude won't have it.
- **A new SED AI action** appears to Claude by itself. **A new SED AI read
  tool** has to be added to `REEXPOSED_TOOL_NAMES` in `lib/mcp/tools/sedai.ts`.

## When it doesn't work

| What you see | Why | What to do |
|---|---|---|
| "You need the Connect Claude (MCP) permission" | Not granted | Grant it (above) |
| "only for members of the Tech department" | Not in Tech | Add them to Tech, then grant it |
| "The Claude (MCP) account is not set up" | The script hasn't run | Run it (above) |
| "The Claude (MCP) account is deactivated" | The emergency stop is on | Activate the account |
| Claude asks to sign in again | Unused for 30 days, or revoked | Connect again |
| The browser returns to the wrong address after Allow | `APP_PUBLIC_URL` is wrong or missing on the server | Set it to `https://lms.sedsolutions.online` and deploy |
