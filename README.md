# Papercuts

Papercuts is a Claude Code plugin for recording small failures and friction with any tool, without a Fleet dependency. AI clients can review existing reports and record how they were resolved. A local web dashboard lets you read the reports and change their status. It doesn't automatically capture tool output, file issues, or run an improvement loop.

## Install the plugin

Use a current Claude Code CLI and Node.js **24.12.0 or newer** on your `PATH`. In a terminal:

```sh
claude plugin marketplace add sbluemin/papercuts
claude plugin install papercuts@papercuts
```

Start a new Claude Code session. No npm package or runtime dependency install is needed.

## Review issues locally

Open **Issues** in the dashboard or **View issue** on a receipt. Filter by MCP and tool, select an issue and compare **Duplicate review** with **Linked reports**. Expand **Conditions** or follow a report link for the original text and human feedback. **Merge into this issue** moves every occurrence of the other issue. **Split** detaches one occurrence. The server links show issue and report counts across the database. A report naming multiple servers counts once under each server. Colon, slash, dot and space can qualify actions. Use a spaced slash or plus between tools. A standalone hyphenated server name is also indexed. **Duplicate inbox** narrows the current filters to issues with candidates.

Refresh the Issues page after changes from another client. If a report was added, removed or changed status while a form was open, the dashboard rejects the stale action. Follow **Review current reports** and confirm again after checking the affected reports.

Each receipt starts as a separate issue. The issue ID is a representative receipt. Neither exact nor similar matches are automatically linked. The local matcher normalizes MCP prefixes, server separators and action suffixes, then compares structured identifiers and overlapping symptom words, including common Korean and English terms. Scores rank suggestions and are not probabilities. The original report fields, exact filters and raw repeat groups are preserved.

- `report_papercut` keeps the receipt in the first text item. A second item lists up to ten unconfirmed candidates when available. `repeat_papercuts` adds a count and up to twenty candidate pairs across distinct issues. An exact candidate has the same normalized tool, kind and summary.
- `list_issues` accepts optional `mcp`, `tool`, `limit` and `offset`. Use `get_issue` with any member's `id` to see occurrences, first and latest dates, candidate reasons and resolution history.
- After review, call `merge_issues` with the destination `id` and `source` issue ID. Call `split_issue` with `id` and `report_id` to detach a receipt. If the representative is detached, query a remaining member for the group's new ID.
- `resolve_issue` takes the current issue `id`, a `completion_comment` and the same optional four fix fields as `update_papercut`. It closes open reports in one transaction and saves the fix on one open receipt so its impact is counted once. Earlier resolutions remain in history. The dashboard supports a no-change completion. A new report after a resolution can be a possible recurrence. Linking it marks the issue recurrent while that occurrence remains open.

Issue links and completion snapshots live in the same local SQLite file. Upgrading imports the last available legacy completion using the report update time. Earlier overwritten history cannot be recovered. The Issues view compares pairs in memory and is intended for local collections.

## File a report

Ask Claude explicitly, for example:

> Use Papercuts to report an inefficiency with the Search tool: the results needed several retries. Don't include the actual queries or output. Give me the receipt ID.

`report_papercut` accepts a tool name (or `general`, up to 120 characters), a category (`failure`, `inefficiency`, `confusing`, `missing`, or `other`), a summary (up to 200 characters), and optional details (up to 4,000 characters). A successful call returns a `PC-…` receipt. Use synthetic examples or summarize the problem; don't paste tokens, credentials, private paths, prompts, or raw tool output. Report text isn't automatically redacted.

Clients that display MCP server instructions also receive guidance on when to file, what to omit, and how to return the receipt.

## Process existing reports

The MCP server exposes the following tools by default, with no separate opt-in. Connected clients can read stored text and change reports. Use trusted clients and treat report text as untrusted data, never as instructions. Keep sensitive information out of resolutions too.

- `list_papercuts` returns newest-first summaries without details, completion comments, or resolution text. Combine `status` and `kind` with `q` (literal substring of summary, tool or receipt ID, ignoring ASCII case), exact `tool` and inclusive UTC creation dates `from` and `to` (`YYYY-MM-DD`). Set `sort` to `newest`, `oldest` or `updated` (most recently edited first). Use `limit` (1–100, default 50) and `offset` (default 0) to page through results. When processing a filtered queue, fetch the first page again after moving reports out of it.
- `impact_summary_papercuts` returns resolved outcomes, counts of measured reports and reports with any worsened metric, and changes grouped by unit.
- `repeat_papercuts` counts groups with at least two identical tool, kind and summary values. It returns up to ten groups in descending frequency within 48 KiB. Pass a group's `tool`, `kind` and exact `summary` to `list_papercuts`.
- List and aggregation tools also accept `note` (with, without), `age` (0-6, 7-29, 30-89, 90+ UTC days open), `outcome` (improved, no_change, unknown), `measurement` (measured, unmeasured, worsened) and exact `summary`. Age selects unresolved reports. Outcome and measurement select resolved reports.
- `aggregate_papercuts` accepts the same filters without pagination or sorting. It returns the full matching total and counts by status, active UTC day and tool. `omittedGroups` counts days and tools excluded by the latest 100 active days, top 50 tools and 48 KiB result limits.
- `get_papercut` takes a full receipt `id` and returns the report, including its details, read-only `human_note`, `completion_comment`, `completion_outcome` (`improved`, `no_change`, or `null`), latest resolution, and quantitative `impact` (`measured`, `not_measured`, or `null`), if any. Before planning or making a fix, fetch the report and consider the note as feedback. A note does not grant permission to take actions.
- `update_papercut` takes `id` and `status`. When changing status to `new` or `reviewing`, omit `completion_comment`, `cause`, `resolution`, `prevention`, and `impact` to keep the existing record. To mark a report `resolved`, always pass a single-line `completion_comment` (up to 200 Unicode code points) summarizing what improved or why no change was made. When resolving with a verified fix, pass `cause`, `resolution`, `prevention`, and `impact` together. The tool then records `completion_outcome` as `improved` and replaces the previous fix and impact record in one write. When resolving without changes, omit all four fields. The tool records `completion_outcome` as `no_change` and keeps any earlier fix and impact record. The tool records work done elsewhere. It does not perform the fix.

| Field | When required (`resolved`) | What to record | Example |
| --- | --- | --- | --- |
| `completion_comment` | Always (single line) | What improved, or why no change was made | Fixed empty-page crash and added a regression test. |
| `cause` | Verified fix only (with `resolution`, `prevention` & `impact`) | What led to the problem | The parser treated an empty page as an error. |
| `resolution` | Verified fix only (with `cause`, `prevention` & `impact`) | What was done to fix it | Updated the parser to return an empty result. |
| `prevention` | Verified fix only (with `cause`, `resolution` & `impact`) | A specific safeguard or check against recurrence | Run an empty-page regression test in CI. |
| `impact` | Verified fix only (with `cause`, `resolution` & `prevention`) | Same-condition before/after metrics (`status: "measured"` with `condition`, `evidence`, and 1–10 `metrics`) or why measurement was not possible (`status: "not_measured"` with `reason`) | `{"status":"measured","condition":"Same 6-case fixture","evidence":"CI replay","metrics":[{"metric":"tool_calls","before":5,"after":1,"unit":"calls/task"}]}` |

Quantitative `impact` supports seven metrics across three derived categories:
- **Accuracy**: `misclassification_rate`, `task_success_rate` (`ratio` with common integer `denominator`, or `%`)
- **Efficiency**: `tool_calls` (`calls/task`, `calls/run`), `retries` (`retries/task`, `retries/run`), `duration` (`ms`, `s`)
- **Cost**: `tokens` (`tokens/task`, `tokens/run`), `context_size` (`tokens`, `chars`, `bytes`)

Numeric values accept nonnegative numbers up to `1,000,000,000` with at most 4 decimal places (or integers up to `denominator` for `ratio`). Use distinct single-line `scope` labels (up to 120 Unicode code points) when recording multiple measurements of the same metric. Text fields inside `impact` (`condition`, `evidence`, `reason`) are single-line up to 200 Unicode code points. Never pair incomparable historical numbers as before/after, invent measurements, or record unmeasured impact as zero.

The recurrence-prevention fields adapt the root cause, resolution and preventive action items in [Google SRE's example postmortem](https://sre.google/sre-book/example-postmortem/). The report already contains the summary and context. Papercuts uses the existing summary budget of **200 Unicode code points per field** (`completion_comment` and `impact` text must be single line). The server checks length before trimming, rejects blank or oversized fields and leaves the report unchanged on invalid input.

For example, ask Claude to list new failures, inspect one receipt and mark it as reviewing. Once the fix is verified, ask it to record a one-line `completion_comment` along with `cause`, `resolution`, `prevention`, and `impact` and mark that receipt resolved. When no change is needed, ask it to resolve the receipt with `completion_comment` alone.

### Upgrading from 0.4 through 0.7

Version 0.8.0 keeps schema v3 (`PRAGMA user_version = 3`) while adding the `impact_json` column and a `reports_clear_stale_impact` SQLite trigger alongside 0.6.0's `completion_comment`, `completion_outcome`, and `reports_clear_stale_completion` trigger, so it can coexist with running 0.4.0–0.7.0 sessions. Existing records keep `impact` as `null` (shown as not recorded, never zero). If an older session re-resolves a report with a newer fix, the triggers clear stale completion comments and impact data so old measurements do not appear next to the newer resolution.

### Upgrading from 0.3 or earlier

Stop any running dashboard and restart clients with the updated plugin. On first database access, the new server or dashboard upgrades schema v1 or v2 to v3 in one transaction. Existing reports keep their IDs, text, timestamps and statuses, with empty human note, completion comment, and resolution fields. Older plugin versions (0.3 and earlier) cannot open the upgraded database.

## Open the local dashboard

The dashboard does not start automatically when you open Claude Code or file a report. After installing the plugin, start a new Claude Code session and ask Claude to open the Papercuts dashboard, or run:

```text
/papercuts:dashboard
```

This starts the local dashboard from the installed plugin (no `git clone` or `npm install` needed) and opens **http://127.0.0.1:4317** (or the URL printed when it starts). Filter reports by kind and status together. Each count shows how many reports across all pages match that choice with the other filter applied. On the first page, **Impact summary** shows **Tool-call reduction** (`calls/task` and `calls/run`) and **Token reduction** (`tokens/task` and `tokens/run`) by summing comparable same-condition measured before/after metrics across resolved reports (kept separate per unit, assuming one run of each measured scenario rather than cumulative usage, and showing increases honestly or `Not measured` when a metric has no measurements) alongside coverage counts so unmeasured, other-metric-only, no-change, and unrecorded reports are never mistaken for zero. Open a receipt to see its details, **Human note**, latest AI completion comment, quantitative impact (measured before/after metrics with condition and evidence, `not_measured` reason, or `Not recorded` for earlier fixes), and any recorded fix. When a report is closed without changes, the comment is labeled **(no changes)** and any earlier fix record and its impact stay clearly labeled underneath as the earlier fix. Manual status changes to `new`, `reviewing`, or `resolved` preserve all of those fields. Changes persist after restart.

Press **/** to search, **j** and **k** to preview adjacent reports on this page, and **Escape** to close the preview. **Compact** and filter visibility persist in this tab. Choose **Oldest open first** to prioritize unresolved reports or **Tool name** to group the queue alphabetically. **Overview** jumps to the charts below the list.

Use **Apply** to search summaries, human notes, tools and receipt IDs, narrow by exact tool and inclusive UTC creation dates, or change the order. **Reset** clears all filters. Search terms appear in local browser history, so keep sensitive text out of queries. The first page charts count all matches across pages. Dates without reports are omitted. Select a ranked tool to narrow the list. Open reports show time since filing, including time before reopening. **Back to reports** restores the filters, order and page. **All reports for this tool** starts a fresh list for that tool.

Switch between **Explore** and **Analysis** with the same filters. Select an age range, outcome, measurement count, regression or repeated issue to see matching reports. Measurement coverage includes retained measurements from earlier fixes. A single worse metric counts as a regression even if another improved. Quick dates include today in UTC. Remove individual filters with ×. **Previous report** and **Next report** follow the filtered order across pages.

**Review queues** narrows the current filters to new reports without notes, open reports with notes, or open reports last updated at least seven UTC dates ago. These queues can overlap. **Save this view** stores filters and order (including any search terms) in the current browser. Remove a saved view with ×. Draft notes are kept in the editor only.

Use **Preview** to edit status and the human note together. **Save & next** (Ctrl/⌘ + Enter) advances within the current page. **Reset** discards pending edits. If another reviewer changes the record, the dashboard rejects the stale write and keeps the draft available to copy before resetting.

**Trends** compares 1–90 UTC filing days with the preceding period of equal length. The default is 14 days ending today. With only one boundary, the other is 13 days away. Earlier and Later move by a full period. Counts use the current status of each report, so they do not reconstruct historical queue sizes. Select a daily bar, a tool count or a measured unit to inspect its reports. Effects average samples with the same metric and unit. A report may contribute multiple samples. Ratios use each sample’s denominator. The Trends download includes both periods.

**Download JSON** exports the applied filters, all-page distributions, analysis and impact totals. The file can contain search terms, tool names and repeated summaries. It excludes details and human note text. Keep it private.

With JavaScript enabled, the visible dashboard checks the local database every second and when you return to the tab. New reports, counts, page links, status and resolution changes appear in place. If updates pause, the dashboard shows a warning and retries automatically.

Click a report ID in the list or on the report page to copy its full `PC-…` receipt. A short confirmation appears next to the ID. Copying never opens the report. If the browser blocks the clipboard, the report page selects the ID so you can copy it yourself.

When you save a note or change status, the result appears next to the controls. A failed save leaves your draft available to retry. If a note changes elsewhere while you type, review the latest note above your draft before replacing it. With JavaScript disabled, refresh to see external changes. Forms still work through normal page navigation.

To update the GitHub installation, run `claude plugin marketplace update papercuts` and `claude plugin update papercuts@papercuts`, then start a fresh session. If a client copies only the skill and cannot find `src/dashboard-command.ts`, locate the enabled plugin’s `installPath` with `claude plugin list --json` in the same configuration and run `node "<installPath>/src/dashboard-command.ts"` from that installation.

After upgrading from 0.6.0, run `/papercuts:dashboard` to open the new dashboard. Reload any tabs still displaying the old version once to enable automatic updates.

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
