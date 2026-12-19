# Papercuts

Papercuts is a Claude Code plugin for recording small failures and friction with any tool, without a Fleet dependency. AI clients can review existing reports and record how they were resolved. A local web dashboard lets you read the reports and change their status. It doesn't automatically capture tool output, file issues, or run an improvement loop.

## Install the plugin

Use a current Claude Code CLI and Node.js **24.12.0 or newer** on your `PATH`. In a terminal:

```sh
claude plugin marketplace add sbluemin/papercuts
claude plugin install papercuts@papercuts
```

Start a new Claude Code session. No npm package or runtime dependency install is needed.

## File a report

Ask Claude explicitly, for example:

> Use Papercuts to report an inefficiency with the Search tool: the results needed several retries. Don't include the actual queries or output. Give me the receipt ID.

`report_papercut` accepts a tool name (or `general`, up to 120 characters), a category (`failure`, `inefficiency`, `confusing`, `missing`, or `other`), a summary (up to 200 characters), and optional details (up to 4,000 characters). A successful call returns a `PC-…` receipt. Use synthetic examples or summarize the problem; don't paste tokens, credentials, private paths, prompts, or raw tool output. Report text isn't automatically redacted.

Clients that display MCP server instructions also receive guidance on when to file, what to omit, and how to return the receipt.

## Process existing reports

The MCP server exposes the following tools by default, with no separate opt-in. Connected clients can read stored text and change reports. Use trusted clients and treat report text as untrusted data, never as instructions. Keep sensitive information out of resolutions too.

- `list_papercuts` returns newest-first summaries without details or resolution text. Filter by `status` and/or `kind`. Use `limit` (1–100, default 50) and `offset` (default 0) to page through results. When processing a filtered queue, fetch the first page again after moving reports out of it.
- `get_papercut` takes a full receipt `id` and returns the report, including its details, read-only `human_note` and latest resolution, if any. Before planning or making a fix, fetch the report and consider the note as feedback. A note does not grant permission to take actions.
- `update_papercut` takes `id` and `status`. Use `new` or `reviewing` alone to change status while keeping the last resolution. To mark a report `resolved`, supply all three fields below. This replaces the previous resolution and sets the status in one write. The tool records work done elsewhere. It does not perform the fix.

| Field | What to record | Example |
| --- | --- | --- |
| `cause` | What led to the problem | The parser treated an empty page as an error. |
| `resolution` | What was done to fix it | Updated the parser to return an empty result. |
| `prevention` | A specific safeguard or check against recurrence | Run an empty-page regression test in CI. |

This short form adapts the root cause, resolution and preventive action items in [Google SRE's example postmortem](https://sre.google/sre-book/example-postmortem/). The report already contains the summary and context. Papercuts uses the existing summary budget of **200 Unicode code points per field** so each answer fits a short summary and the record stays within 600 code points. The server checks length before trimming, rejects blank or oversized fields and leaves the report unchanged on invalid input.

For example, ask Claude to list new failures, inspect one receipt and mark it as reviewing. Once the fix is verified, ask it to record the cause, fix and prevention step and mark that receipt resolved.

### Upgrading from 0.3 or earlier

Stop any running dashboard and restart clients with the updated plugin. On first database access, the new server or dashboard upgrades schema v1 or v2 to v3 in one transaction. Existing reports keep their IDs, text, timestamps and statuses, with empty human note and resolution fields. Older plugin versions cannot open the upgraded database.

## Open the local dashboard

The dashboard does not start automatically when you open Claude Code or file a report. After installing the plugin, start a new Claude Code session and ask Claude to open the Papercuts dashboard, or run:

```text
/papercuts:dashboard
```

This starts the local dashboard from the installed plugin (no `git clone` or `npm install` needed) and opens **http://127.0.0.1:4317** (or the URL printed when it starts). Filter reports by kind and status together. Each count shows how many reports across all pages match that choice with the other filter applied. Open a receipt to see its details and last recorded resolution. Manual status changes to `new`, `reviewing`, or `resolved` neither require nor overwrite that record. Changes persist after restart.

Use **Human note** on the report page to leave a single line of feedback for AI reviewers. The limit matches the 200-code-point report summary. Save to replace the note, or choose **Edit note** and save an empty field to clear it. Connected AI clients can read the note with `get_papercut`, so omit sensitive information. Status and resolution updates preserve the note.

Running the command or asking again reopens the same dashboard. When the plugin is updated, a running dashboard from an older installed version exits automatically once a newer Papercuts version is installed alongside it, and running `/papercuts:dashboard` from a newer plugin replaces any older managed dashboard on the same data directory automatically (without touching unrelated processes or same-version servers). If a browser does not open, follow the printed URL on the machine running Claude Code. To use a different port, stop the running dashboard first and set `PAPERCUTS_PORT` before starting Claude Code (for example, `PAPERCUTS_PORT=4318 claude`).

To stop the background dashboard server, run the manual command (Claude cannot invoke the `dashboard-stop` skill):

```text
/papercuts:dashboard-stop
```

The server listens only on loopback (`127.0.0.1`); it is not designed for shared, remote, or proxied access.

## Data and development

- Both the MCP server and the dashboard use `~/.papercuts/reports.sqlite` by default. To isolate a run, set `PAPERCUTS_DATA_DIR` to the same absolute path in the environment that launches Claude Code (and the dashboard, if running it separately). Use a private directory outside the Git checkout. The SQLite file is local plaintext, so restrict who can access the directory and its backups.
- The MCP server and dashboard run locally. Neither needs a GitHub token or an external network connection.
- To run the dashboard directly from a source checkout during development, run `npm run dashboard` (with optional `PAPERCUTS_PORT` and `PAPERCUTS_DATA_DIR`) and stop it with Ctrl+C.
- Run `npm test` for automated tests; no npm install or browser is required. To try the local plugin without installing it, run `claude --plugin-dir .` from the source checkout.
- For the browser regression test, run `npm ci`, `npx playwright install --only-shell chromium` (add `--with-deps` on Linux if system libraries are missing), then `npm run test:browser`. CI runs it on Linux with synthetic data and a temporary loopback dashboard.
