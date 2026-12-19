# Papercuts

Papercuts is a Claude Code plugin for recording small failures and friction with any tool, without a Fleet dependency. A local web dashboard lets you read the reports and update their status. It doesn't automatically capture tool output, file issues, or run an improvement loop.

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

## Open the local dashboard

The dashboard does not start automatically when you open Claude Code or file a report. After installing the plugin, start a new Claude Code session and ask Claude to open the Papercuts dashboard, or run:

```text
/papercuts:dashboard
```

This starts the local dashboard from the installed plugin (no `git clone` or `npm install` needed) and opens **http://127.0.0.1:4317** (or the URL printed when it starts). Filter reports by kind and status together. Each count shows how many reports across all pages match that choice with the other filter applied. Open a receipt to see its details, and set its status to `new`, `reviewing`, or `resolved`. Changes persist after restart.

Running the command or asking again reopens the same dashboard. If a browser does not open, follow the printed URL on the machine running Claude Code. To use a different port, stop the running dashboard first and set `PAPERCUTS_PORT` before starting Claude Code (for example, `PAPERCUTS_PORT=4318 claude`).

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
