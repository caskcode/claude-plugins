#!/bin/sh
# The session.end flush (spec §5.2), started by the Collector's mod:
#
#   sh flush.sh DATA BODY...
#
# Posts each BODY, a /records body the mod wrote under DATA/flush/, to the web
# trigger in DATA/credential, then removes it. The posting runs in the
# background with its output closed, so the mod's call returns at once and the
# posting outlives the session's exit (session.end hooks share 1.5 s).
#
# It never moves a cursor or writes the mod's state: the next sweep sends the
# same records again, and the app ignores what it has (INSERT IGNORE). So it
# stops at the first answer other than 200 and drops the rest; the sweep
# handles that answer as spec §5.5 says.
#
# The bearer goes to curl on stdin (post_bearer), never in its arguments, and
# only to a URL that passes lib.sh's TRIGGER_URL_PATTERN.
#
# shellcheck shell=sh

here=$(dirname "$0")
# shellcheck source=lib.sh
. "$here/lib.sh"

data=${1%/}
shift
case $data in
    /*) ;;
    *) exit 0 ;;
esac

# Only the mod's own bodies are sent or removed.
bodies=
for body in "$@"; do
    case $body in
        "$data"/flush/*.json) bodies="$bodies$body$nl" ;;
    esac
done

url=$(file_value "$data/credential" url)
secret=$(file_value "$data/credential" secret)
if ! is_secret "$secret" || ! is_trigger_url "$url" || ! command -v curl >/dev/null 2>&1; then
    # Nothing may be sent: the next sweep sends these records.
    printf '%s' "$bodies" | while IFS= read -r body; do rm -f "$body"; done
    exit 0
fi

(
    # Outlives a terminal that closes; an asynchronous list ignores SIGINT already.
    trap '' HUP
    sending=yes
    printf '%s' "$bodies" | while IFS= read -r body; do
        if [ "$sending" = yes ]; then
            status=$(post_bearer "$secret" "$url/records" "@$body" 10)
            [ "$status" = 200 ] || sending=no
        fi
        rm -f "$body"
    done
) </dev/null >/dev/null 2>&1 &
