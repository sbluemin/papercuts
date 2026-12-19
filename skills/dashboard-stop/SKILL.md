---
name: dashboard-stop
description: Stop the local Papercuts dashboard for this data directory.
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/src/dashboard-command.ts" stop)
---

Report the following command result verbatim. Do not run additional commands.

!`node "${CLAUDE_PLUGIN_ROOT}/src/dashboard-command.ts" stop`
