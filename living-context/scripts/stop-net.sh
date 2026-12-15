#!/bin/sh
# Stop (spec §12.2). Stops the main agent at most once a session, when the
# session named a Work item and the main agent itself edited files but
# recorded nothing, to record what it learned or say there is nothing. A
# sub-agent's edits and recordings are its own, never the main agent's, and a
# Stop input carrying an agent_id does nothing: sub-agents are asked by
# subagent-net.sh. Never while the agent is already continuing for a Stop
# hook. State: the main agent's `stop-nudged`. Records nothing.

[ -r "${0%/*}/common.sh" ] || exit 0
# shellcheck source-path=SCRIPTDIR source=common.sh
. "${0%/*}/common.sh"

hook_start main-agent || exit 0

remind_to_record "Before you finish: if this session learned something a teammate starting later work in this area should know, record it now with record_context, following the Living Context skill. If nothing qualifies, reply only 'Nothing to record.'"

exit 0
