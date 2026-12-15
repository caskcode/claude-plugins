---
name: connect
description: Connect this machine to TokenLens on your Jira site, so the tokens Claude Code uses here count toward the Jira Work items you work on.
argument-hint: <site> | <code>
disable-model-invocation: true
---

The TokenLens connect hook should have handled this command before it reached you, and it didn't run. Don't try to connect by any other means. Tell the user, in one or two sentences, that the token-lens plugin's hook didn't run, so nothing was connected, and that they can check that the plugin is enabled (`/plugin`) and that hooks aren't disabled in their settings, then run the command again.
