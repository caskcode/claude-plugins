#!/bin/sh
# /token-lens:include (spec §5.7), run by a UserPromptExpansion hook that
# always blocks the expansion, so no model turn runs.
#
# Includes the session's repository again: closes its open window in
# ${CLAUDE_PLUGIN_DATA}/exclusions with the time now. Usage from then on is
# sent; usage from inside the window never is, and the mod's cursors have
# moved past it, so nothing is resent.
#
# Takes no arguments, and reads nothing from the hook's input.
#
# shellcheck shell=sh

here=$(dirname "$0")
# shellcheck source=lib.sh
. "$here/lib.sh"

data=$(data_dir) ||
    finish 'TokenLens: Claude Code gave this hook no plugin data folder (CLAUDE_PLUGIN_DATA), so there are no exclusions to find. Update Claude Code and try again.'
list="$data/exclusions"
repository=$(command_repository "$data" include) || exit 2

exclusions_lock "$data"
since=$(open_exclusion "$list" "$repository")
[ -n "$since" ] ||
    finish "TokenLens: $repository isn't excluded, so its usage is sent already."

# Each open window of the repository gets the time now, keeping its
# excluded-at (`-` when that can't be read: it reaches back to the start);
# every other line stays as it was.
# shellcheck disable=SC2016 # an awk program: its $ are awk's
rewrite_exclusions "$list" '
    NF > 0 && repo == repository && until == "-" { print repo " " from " " now; next }
    { print line }
' -v repository="$repository" -v now="$(utc_now)" ||
    finish "TokenLens: could not write $list, so $repository is still excluded. Check that folder, then run /token-lens:include again."

finish "TokenLens: included $repository again. Its usage from now on is sent; what it used while excluded, since $(utc_shown "$since"), never is."
