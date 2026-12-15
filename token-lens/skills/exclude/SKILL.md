---
name: exclude
description: Stop TokenLens sending usage from this session's repository, from any session on this machine, until /token-lens:include.
disable-model-invocation: true
---

The TokenLens exclude hook should have handled this command before it reached you, and it didn't run. Don't try to exclude the repository by any other means. Tell the user, in one or two sentences, that the token-lens plugin's hook didn't run, so the repository is not excluded and its usage is still sent, and that they can check that the plugin is enabled (`/plugin`) and that hooks aren't disabled in their settings, then run the command again.
