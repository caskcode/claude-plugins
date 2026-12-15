#!/bin/sh
# SubagentStop (spec §12.2). Sub-agents never fire Stop, so the Stop net
# never asks them. Stops each sub-agent at most once in its life, by its
# agent_id, so one resumed later isn't asked again: when the session named a
# Work item and this sub-agent itself edited files but recorded nothing, to
# record what it learned and then hand back its full report again, since the
# agent that started it sees only its last one. Never while it is already
# continuing for a stop hook. Does nothing for an input with no usable
# agent_id, and never reads or writes the main agent's state. State: the
# sub-agent's `stop-nudged`. Records nothing.

[ -r "${0%/*}/common.sh" ] || exit 0
# shellcheck source-path=SCRIPTDIR source=common.sh
. "${0%/*}/common.sh"

hook_start sub-agent || exit 0

remind_to_record "Before you hand back: if you learned something a teammate starting later work in this area should know, record it now with record_context, following the Living Context skill. Then hand back your full report again, as you would have; the agent that started you sees only your last report."

exit 0
