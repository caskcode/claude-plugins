#!/bin/sh
# SubagentStart (spec §12.2). The UserPromptSubmit hooks never reach a
# sub-agent, so when the session has noted Work item keys, from its prompts
# or its branch, tells each new sub-agent which ones, with the repository
# its `cwd` is in, and to call get_context for the one its task is on when
# no pack for it is in its context. The keys are the session's only: the
# sub-agent's own branch, as a worktree sub-agent's, is never read. Says it
# again on every start, a resumed sub-agent's too: Claude Code adds it only
# when the sub-agent's context doesn't hold it already. Does nothing for an
# input with no usable agent_id. Only reads the session's `keys`: writes no
# state and makes no directory. Records nothing.

[ -r "${0%/*}/common.sh" ] || exit 0
# shellcheck source-path=SCRIPTDIR source=common.sh
. "${0%/*}/common.sh"

hook_input sub-agent || exit 0

keys=$(session_keys | awk 'NR > 1 { printf ", " } { printf "%s", $0 }')
[ -n "$keys" ] || exit 0

repository=
[ -z "$cwd" ] || repository=$(repository_of "$cwd")

add_context SubagentStart \
    "Living Context: this session is on $keys${repository:+ (repository is $repository)}. If your task is on one of these and no Living Context pack for it is in your context, call get_context with its key."

exit 0
