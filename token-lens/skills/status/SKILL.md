---
name: status
description: Show what TokenLens sends from this machine, whether the Connection works, what was sent and is waiting, the excluded repositories, and the fields sent and never sent.
disable-model-invocation: true
---

The TokenLens status hook should have handled this command before it reached you, and it didn't run. Don't try to find the status by any other means. Tell the user, in one or two sentences, that the token-lens plugin's hook didn't run, so no status was shown, and that they can check that the plugin is enabled (`/plugin`) and that hooks aren't disabled in their settings, then run the command again.
