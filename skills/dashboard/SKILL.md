---
name: dashboard
description: Open the local Papercuts dashboard in your browser.
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/src/dashboard-command.ts")
---

Report the following command result verbatim. Do not run additional commands.

!`node "${CLAUDE_PLUGIN_ROOT}/src/dashboard-command.ts"`
