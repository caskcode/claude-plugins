#!/bin/sh
# /token-lens:exclude (spec §5.7), run by a UserPromptExpansion hook that
# always blocks the expansion, so no model turn runs.
#
# Excludes the session's repository, its normalized origin as the mod stored
# it in ${CLAUDE_PLUGIN_DATA}/sessions/<id>/repository, from now on: it adds
# a window to ${CLAUDE_PLUGIN_DATA}/exclusions, the repository and the time,
# which /token-lens:include closes. The mod never sends a record of that
# repository from inside a window, from any session, backfill included.
#
# Takes no arguments, and reads nothing from the hook's input.
#
# shellcheck shell=sh

here=$(dirname "$0")
# shellcheck source=lib.sh
. "$here/lib.sh"

data=$(data_dir) ||
    finish 'TokenLens: Claude Code gave this hook no plugin data folder (CLAUDE_PLUGIN_DATA), so there is nowhere to keep the exclusions. Update Claude Code and try again.'
list="$data/exclusions"
repository=$(command_repository "$data" exclude) || exit 2

exclusions_lock "$data"
since=$(open_exclusion "$list" "$repository")
if [ -n "$since" ]; then
    finish "TokenLens: $repository is excluded already, since $(utc_shown "$since"). Run /token-lens:include to send its usage again."
fi

# The list as it was, then the new window.
# shellcheck disable=SC2016 # an awk program: its $ are awk's
rewrite_exclusions "$list" '{ print line } END { print repository " " now }' \
    -v repository="$repository" -v now="$(utc_now)" ||
    finish "TokenLens: could not write $list, so nothing changed. Check that folder, then run /token-lens:exclude again."

finish "TokenLens: excluded $repository. From now on, no usage from it is sent, from any session on this computer, backfill included, until you run /token-lens:include. Records sent before stay."
