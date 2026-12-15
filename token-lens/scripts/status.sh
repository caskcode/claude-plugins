#!/bin/sh
# /token-lens:status (spec §5.7), run by a UserPromptExpansion hook that
# always blocks the expansion, so no model turn runs.
#
# Prints what the Collector sends from this computer:
#   - status.txt, which the mod rewrites after every send: the Connection and
#     whether sending works, the last send, the records sent and waiting, the
#     last error, and the backfilled sessions sent with no repository;
#   - from the files sh writes, read now, since exclude and include run no
#     turn for the mod to rewrite status.txt after: the excluded
#     repositories, and earlier connections still waiting to be revoked;
#   - the fields sent, and what is never sent.
#
# Takes no arguments, and reads nothing from the hook's input.
#
# shellcheck shell=sh

here=$(dirname "$0")
# shellcheck source=lib.sh
. "$here/lib.sh"

data=$(data_dir) ||
    finish 'TokenLens: Claude Code gave this hook no plugin data folder (CLAUDE_PLUGIN_DATA), so there is no status to show. Update Claude Code and try again.'
credential="$data/credential"
status="$data/status.txt"
list="$data/exclusions"

# connection_text: the mod's status.txt, or what stands in for it while the
# mod hasn't written one under the credential there now: one older than the
# credential, or one naming another site, computer or web trigger (a
# reconnect within the second status.txt was written in).
connection_text() {
    if [ ! -f "$credential" ]; then
        printf '%s\n' 'TokenLens: not connected. Run /token-lens:connect <site> to connect this computer.'
        return
    fi
    site=$(file_value "$credential" site)
    label=$(file_value "$credential" label)
    url=$(file_value "$credential" url)
    host=${url#https://}
    host=${host%%/*}
    header="TokenLens: connected to ${site:-a Jira site} as ${label:-this computer}.
Web trigger: $host"
    if [ -r "$status" ] && [ ! "$status" -ot "$credential" ] &&
        [ "$(head -n 2 "$status" 2>/dev/null)" = "$header" ]; then
        cat "$status"
    else
        printf '%s\n%s\n' "$header" \
            'Sending: nothing sent under this connection yet. The backfill starts at your next turn or session start.'
    fi
}

# exclusions_text: the repositories excluded now, and the earlier windows,
# whose usage is never sent either.
exclusions_text() {
    current=
    earlier=
    current_count=0
    earlier_count=0
    old_ifs=$IFS
    IFS=$nl
    for window in $(exclusion_windows "$list"); do
        IFS=' '
        # shellcheck disable=SC2086 # split into its fields on purpose
        set -- $window
        IFS=$nl
        if [ "$3" = - ]; then
            current="$current$nl  $1, since $(utc_shown "$2")"
            current_count=$((current_count + 1))
        else
            earlier="$earlier$nl  $1, from $(utc_shown "$2") to $(utc_shown "$3")"
            earlier_count=$((earlier_count + 1))
        fi
    done
    IFS=$old_ifs
    if [ "$current_count" -eq 0 ]; then
        printf 'Excluded repositories: none\n'
    else
        printf 'Excluded repositories: %s%s\n' "$current_count" "$current"
    fi
    if [ "$earlier_count" -gt 0 ]; then
        printf 'Earlier exclusions, whose usage is never sent: %s%s\n' "$earlier_count" "$earlier"
    fi
}

# revoke_text: earlier connections a reconnect couldn't revoke (spec §6.1), if any.
revoke_text() {
    # shellcheck disable=SC2012 # the names are ours: a timestamp and a pid
    kept=$(ls "$data/revoke-later" 2>/dev/null | wc -l | tr -d ' ')
    case $kept in
        '' | 0) return ;;
        1) kept='1 earlier connection' ;;
        *) kept="$kept earlier connections" ;;
    esac
    printf '%s\n' "Not disconnected yet: $kept TokenLens couldn't revoke. It tries again at every session start, /token-lens:connect and /token-lens:disconnect."
}

text="$(connection_text)
$(exclusions_text)"
revoke=$(revoke_text)
[ -z "$revoke" ] || text="$text
$revoke"
finish "$text

$(fields_text)"
