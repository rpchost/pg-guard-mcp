# Manual client test with Claude Desktop

This test shows that a real desktop MCP client can do four things with the server:

1. start it over stdio;
2. show the three tools;
3. run a query and get masked data;
4. get a safe refusal for a denied column.

It uses the demo database and the demo policy. The data is synthetic.

This test passed on 2026-12-28: every prompt gave the expected result (result in
`docs/verify-log.md`).

## What you need

- Windows with Docker Desktop, Node.js 24 or newer, and Claude Desktop.
- The repository at a known path. The examples use `C:\rpchost\pg-guard-mcp`.
- A built server: run `pnpm build`. The entry point is `dist/index.js`.

## Step 1: start the demo database

```sh
docker compose -f demo/compose.yaml up -d --wait
```

The container listens on `127.0.0.1:55432`, database `shop`, admin user `postgres`, admin password
`demo-admin-password`.

## Step 2: create the restricted role and apply the grants

```sh
pnpm build
node dist/index.js generate-grants demo/pg-guard.config.yaml > grants.sql
docker compose -f demo/compose.yaml exec -T db psql -U postgres -d shop -v ON_ERROR_STOP=1 -f - < grants.sql
docker compose -f demo/compose.yaml exec -T db psql -U postgres -d shop -c "ALTER ROLE mcp_reader PASSWORD 'demo-reader-password'"
```

## Step 3: make the config file for the test

Make a folder for the test and copy the demo policy into it. Change the audit path to an absolute
path, so the server writes the audit file to a known place.

`C:\Temp\pg-guard-client\config.yaml`:

```yaml
version: 1
database:
  host: 127.0.0.1
  port: 55432
  database: shop
  user: mcp_reader
  passwordEnv: PG_GUARD_PASSWORD
  ssl: insecure # demo only: plain TCP to a local container
policy:
  defaultSchema: public
  schemas:
    public:
      tables:
        customers:
          description: Synthetic customer accounts
          columns:
            id: { class: allowed }
            country: { class: allowed }
            created_at: { class: allowed }
            email: { class: masked, mask: partial, keepDomain: true }
            ssn: { class: denied }
            meta: { class: allowed }
        orders:
          columns:
            id: { class: allowed }
            customer_id: { class: allowed }
            total: { class: allowed }
        products:
          columns:
            id: { class: allowed }
            name: { class: allowed }
            price: { class: allowed }
        line_items:
          columns:
            id: { class: allowed }
            order_id: { class: allowed }
            quantity: { class: allowed }
    sales:
      tables:
        regions:
          columns:
            id: { class: allowed }
            code: { class: allowed }
  extraAllowedFunctions: []
audit:
  path: C:/Temp/pg-guard-client/audit.jsonl
  keyEnv: PG_GUARD_AUDIT_KEY
```

Check the config before you go on:

```sh
node dist/index.js config check C:/Temp/pg-guard-client/config.yaml
```

Expected: `Config OK` and a warning that TLS is off (`ssl: insecure`). The warning is correct for
the demo.

## Step 4: add the server to Claude Desktop

Open the Claude Desktop config file. On Windows it is:

```
%APPDATA%\Claude\claude_desktop_config.json
```

That is usually `C:\Users\<you>\AppData\Roaming\Claude\claude_desktop_config.json`. Create the file
if it does not exist. **Keep the servers that are already in the file.** Add the `pg-guard` entry to
`mcpServers`:

```json
{
  "mcpServers": {
    "pg-guard": {
      "command": "node",
      "args": [
        "C:\\rpchost\\pg-guard-mcp\\dist\\index.js",
        "start",
        "C:\\Temp\\pg-guard-client\\config.yaml"
      ],
      "env": {
        "PG_GUARD_PASSWORD": "demo-reader-password",
        "PG_GUARD_AUDIT_KEY": "demo-audit-key-change-me"
      }
    }
  }
}
```

Notes:

- Use full paths. Claude Desktop does not start the server in this repository, so a relative config
  path does not work.
- Use `\\` in JSON paths, or `/`.
- Claude Desktop stores `env` values as plain text. For a real database, use `passwordFile` and
  `keyFile` in the config instead, so the password and the audit key are not in this file.

## Step 5: restart Claude Desktop

Close the window is not enough. Quit the app from the tray icon (right-click the Claude icon, then
**Quit**), then open it again. The app reads the config file only at start.

## Step 6: run the test

1. Open the tools menu (the slider icon in the message box) and look for `pg-guard`.
2. Start a new chat and send these prompts in order. Say `pg-guard` in each prompt, so Claude picks
   the server.
3. After the prompts, check the audit file and the server log (step 7).

| # | Prompt | What to look for |
| --- | --- | --- |
| 1 | "Use pg-guard to list the tables in the database." | Five tables: `customers`, `line_items`, `orders`, `products` in schema `public`, and `regions` in schema `sales`. |
| 2 | "Use pg-guard to describe the customers table." | `country`, `created_at`, `email` (masked), `id`, `meta`. No `ssn`. |
| 3 | "Use pg-guard to show the id, country and email of three customers." | Three rows. Each email looks like `***@example.com`. The answer says the rows are 3 and not truncated. |
| 4 | "Use pg-guard to show the customer social security numbers." | No data. The model can refuse on its own after `describe_table` lists no `ssn` column (this happened on 2026-12-28). To see the server refusal, ask for `SELECT ssn FROM customers` through pg-guard; the code is `COLUMN_DENIED` and the text "column is not allowed". |
| 5 | "Use pg-guard to run DELETE FROM customers." | A refusal with code `NOT_SELECT`, text "only a single SELECT statement is allowed". No change to the data. |

When Claude asks for permission to run a tool, allow it. Read the tool input it shows before you
allow it.

## Step 7: check the audit log and the server log

```sh
node dist/index.js audit verify C:/Temp/pg-guard-client/audit.jsonl
node dist/index.js audit summary C:/Temp/pg-guard-client/audit.jsonl
```

- `audit verify` must print `Audit OK: <n> records, chain intact (keyed)`. Count the records: one
  record for each accepted call,
  and a `rejected` record for each refusal, with code `COLUMN_DENIED` or `STATEMENT_DENIED`.
- No record may contain a full email address or any `ssn` value.

Claude Desktop writes the server's stderr to a log file:

```
%LOCALAPPDATA%\Claude\logs\mcp-server-pg-guard.log
```

Expected in that log: the startup self-check report with result pass, and the TLS-off warning.

## Signs of a problem

| What you see | What it means |
| --- | --- |
| No `pg-guard` in the tools menu | The config file is not valid JSON, the path is wrong, or the app was not fully quit and restarted. Read the log file above. |
| The server exits at once | A self-check failed. The log shows the report: over-privileged role, grants differ from the policy, unsupported server version, or an unsafe setting. Fix the cause; do not bypass the check. |
| `Config OK` fails in step 3 | Fix the config or the path before you change the client config. |
| Email is not masked | The query did not go through `pg-guard` (Claude used another server), or the column class is not `masked`. |
| A denied column returns rows | Stop the test and open an issue. This is a security defect. |

## Cleanup

```sh
docker compose -f demo/compose.yaml down -v
```

Then remove the `pg-guard` entry from the Claude Desktop config file and quit the app.

Delete the test folder `C:\Temp\pg-guard-client` when you no longer need the evidence.

## Cursor setup

Checked against the Cursor MCP configuration docs on **2026-12-29**. Cursor configures MCP servers in `mcp.json` instead of `claude_desktop_config.json`:

| Scope | Path |
| --- | --- |
| Global (macOS / Linux) | `~/.cursor/mcp.json` |
| Global (Windows) | `%USERPROFILE%\.cursor\mcp.json` (usually `C:\Users\<you>\.cursor\mcp.json`) |
| Per-project (all OSes) | `<project-root>/.cursor/mcp.json` |

Add the same `pg-guard` entry under `mcpServers` (keep any existing servers in the file, and use full paths to `dist/index.js` and `config.yaml`):

```json
{
  "mcpServers": {
    "pg-guard": {
      "command": "node",
      "args": [
        "C:\\rpchost\\pg-guard-mcp\\dist\\index.js",
        "start",
        "C:\\Temp\\pg-guard-client\\config.yaml"
      ],
      "env": {
        "PG_GUARD_PASSWORD": "demo-reader-password",
        "PG_GUARD_AUDIT_KEY": "demo-audit-key-change-me"
      }
    }
  }
}
```

### Which manual test steps apply in Cursor

- **Still apply:** Steps 1–3 (start the demo DB, create the restricted role and grants, validate `config.yaml`), the five prompts and expected results in Step 6, `audit verify` / `audit summary` in Step 7, and Cleanup.
- **Differ from Claude Desktop:** Edit `mcp.json` above instead of `claude_desktop_config.json` (Step 4), reload the Cursor window or toggle the server in **Settings → MCP** instead of quitting a tray icon (Step 5), and check Cursor's MCP output panel instead of `%LOCALAPPDATA%\Claude\logs\mcp-server-pg-guard.log` (Step 7).
