---
name: disconnect
description: Disconnect this machine from TokenLens, so Claude Code here stops sending usage records. Records already sent stay.
disable-model-invocation: true
---

The TokenLens disconnect hook should have handled this command before it reached you, and it didn't run. Don't try to disconnect by any other means. Tell the user, in one or two sentences, that the token-lens plugin's hook didn't run, so this machine is still connected, and that they can check that the plugin is enabled (`/plugin`) and that hooks aren't disabled in their settings, then run the command again.
