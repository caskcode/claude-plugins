---
name: include
description: Let TokenLens send usage from this session's repository again, after /token-lens:exclude. Usage from while it was excluded is never sent.
disable-model-invocation: true
---

The TokenLens include hook should have handled this command before it reached you, and it didn't run. Don't try to include the repository by any other means. Tell the user, in one or two sentences, that the token-lens plugin's hook didn't run, so the repository is still excluded, and that they can check that the plugin is enabled (`/plugin`) and that hooks aren't disabled in their settings, then run the command again.
