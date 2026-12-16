# token-lens

The Collector for TokenLens, a Forge app for Jira that counts the tokens Claude Code spends on each Jira Work item and rolls them up the hierarchy. This plugin reads the session transcripts Claude Code already writes on your computer and sends their token counts, never their content, to the TokenLens app on one Jira site. It reads transcripts from Claude Code 2.1.307 on, was tested on 2.1.346 and 2.1.347, and needs TokenLens installed on your Jira site.

## Install and connect

> [!WARNING]
> **Connecting sends up to 30 days of history from every Claude Code project on this computer**, not only the repository you are in: every transcript under `~/.claude/projects` (or `$CLAUDE_CONFIG_DIR/projects`) changed in the last 30 days, from the first turn or session start after you connect. Once the code is accepted, `/token-lens:connect` tells you how many transcript files that is. `/token-lens:exclude` keeps a repository out only from the moment you run it.

```text
/plugin marketplace add caskcode/claude-plugins
/plugin install token-lens@caskcode
/token-lens:connect acme.atlassian.net
```

`/token-lens:connect <site>` opens TokenLens in your Jira personal settings on that site and prints the link too. Open the printed link yourself where no browser opens, in a browser signed in to the site; if you weren't signed in, sign in, then open the printed link again. Click Connect there, and paste the command it shows back into Claude Code: `/token-lens:connect tl1_…`. The code lasts 10 minutes.

Then work on branches named with a Work item key, such as `TL-14-panel`. Usage on other branches counts as Unattributed tokens, which only you and Jira admins see.

## Commands

| Command                      | Does                                                                                                                                                                                                                                |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/token-lens:connect <site>` | Starts connecting this computer to a site; `/token-lens:connect tl1_…` finishes it.                                                                                                                                                 |
| `/token-lens:status`         | Shows the site and whether sending works, the last send, the records sent today and in total, the transcript files still waiting, the last error, the excluded repositories, sessions sent with no repository, and the fields sent. |
| `/token-lens:exclude`        | Stops sending usage from this session's repository, from any session on this computer, until `/token-lens:include`. Records sent before stay.                                                                                       |
| `/token-lens:include`        | Sends that repository's usage again from now on. Usage from while it was excluded is never sent.                                                                                                                                    |
| `/token-lens:disconnect`     | Disconnects this computer: once the site confirms, it deletes the computer's credential; otherwise it says to run it again. Records already sent stay.                                                                              |

## What it sends

```text
Fields sent, for each model call (a Usage record): id, occurred_at, tool, tool_version, model, speed, input_tokens, output_tokens, cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens, web_search_requests, skill, session_id, agent_id, repository (host/owner/name of the git origin, with no credentials), branch.
For each use of a skill (a Skill invocation): id, skill, occurred_at, session_id, agent_id, branch.
Never sent: prompts, responses, code or file contents, file paths, tool inputs and outputs, skill arguments, or the directory a session runs in.
```

## Limits

- **The sender is off wherever Claude Code mods are off:** `--bare` and `--safe-mode`, `allowManagedModsOnly`, a folder you haven't trusted, Anthropic's remote rollout switch for mods, three crashes of the hooks worker in one session, and Claude Desktop sessions in WSL. The next session start where mods run sends what was missed, while the transcripts are still on disk.
- **Remote machines** need the plugin installed on the remote host.
- **Windows** is best effort and untested.
- **Measured tokens are a floor:** some model calls, such as background Haiku calls and most compaction calls, write no transcript line, so they are never counted.
