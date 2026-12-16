#!/bin/sh
# /token-lens:connect (spec §6.1, ADR 0001), run by a UserPromptExpansion
# hook that always blocks the expansion, so no model turn runs.
#
#   /token-lens:connect <site>    acme, acme.atlassian.net or a URL on the site.
#       Makes a 256-bit secret S, keeps it in ${CLAUDE_PLUGIN_DATA}/pending
#       (0600), and opens TokenLens in Jira's personal settings with only
#       H = base64url(SHA-256(S))
#       and this machine's hostname in the link.
#   /token-lens:connect tl1_...   The code that page shows.
#       Checks that it names a Forge web trigger, POSTs /activate with
#       `Authorization: Bearer S` and {nonce}, and on 200 revokes the
#       machine's previous secret, if any, with /revoke at that secret's own
#       trigger, then puts the credential in place,
#       ${CLAUDE_PLUGIN_DATA}/credential (0600): plain `name=value` lines,
#       `url`, `secret`, `site` and `label`. A previous secret that couldn't
#       be revoked is kept in revoke-later/, and the next connect tries again.
#       The new credential starts a new cursor epoch, so the mod backfills
#       every transcript from the last 30 days (spec §5.2); the message counts
#       those files, and lists the fields sent and never sent (spec §5.7).
#
# S goes only to the web trigger URL the code names, and only after that URL
# passes lib.sh's TRIGGER_URL_PATTERN, so a pasted code can't send it
# anywhere else. A previous secret goes only to its credential's URL, after
# the same check.
#
# shellcheck shell=sh

here=$(dirname "$0")
# shellcheck source=app.sh
. "$here/app.sh"
# shellcheck source=lib.sh
. "$here/lib.sh"

USAGE='Usage:
  /token-lens:connect <site>     e.g. /token-lens:connect acme.atlassian.net
  /token-lens:connect <code>     the tl1_ code '"$TOKENLENS_PAGE"' shows'

# site_host TEXT: the site's host from `acme`, `acme.atlassian.net` or a URL
# on it, lowercased; fails on anything else.
site_host() {
    site=$1
    case $site in
        [Hh][Tt][Tt][Pp][Ss]://*) site=${site#*://} ;;
        *://*) return 1 ;;
    esac
    site=${site%%[/?#]*}
    site=$(printf '%s' "$site" | tr 'A-Z' 'a-z')
    case $site in
        *.*) ;;
        *) site=$site.atlassian.net ;;
    esac
    case $site in
        '' | *[!a-z0-9.-]* | .* | -* | *. | *..*) return 1 ;;
    esac
    printf '%s\n' "$site"
}

# machine_label: this machine's hostname, cut to whole characters within 64
# bytes, so within the Connection label's 64 characters (spec §4.3).
machine_label() {
    label=$(hostname 2>/dev/null)
    [ -n "$label" ] || label=$(uname -n 2>/dev/null)
    label=$(printf '%s' "$label" | tr -d '\000-\037\177' | utf8_prefix 64)
    [ -n "$label" ] || label=computer
    printf '%s\n' "$label"
}

# open_browser URL: opens URL in the developer's browser, where there is one
# on this machine; fails where there isn't (an SSH session, no display) or
# when the opener fails.
open_browser() {
    [ -z "${SSH_CONNECTION:-}${SSH_TTY:-}" ] || return 1
    case $(uname -s 2>/dev/null) in
        Darwin)
            command -v open >/dev/null 2>&1 && open "$1" >/dev/null 2>&1
            ;;
        *)
            [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ] || return 1
            command -v xdg-open >/dev/null 2>&1 && xdg-open "$1" >/dev/null 2>&1
            ;;
    esac
}

# start SITE: step 1, making S and opening TokenLens in the developer's Jira
# personal settings, at the route the personal settings page reads (spec §6.1,
# ADR 0007). The path is a contract: common/src/connect.ts's
# personalSettingsPath, which the tests check this against.
start() {
    host=$(site_host "$1") || finish "TokenLens: \"$1\" isn't a Jira site. Give its name, like acme or acme.atlassian.net.

$USAGE"
    secret=$(new_secret)
    [ ${#secret} -eq 43 ] || finish 'TokenLens: could not make a secret from /dev/urandom.'
    hash=$(secret_hash "$secret") ||
        finish 'TokenLens: no SHA-256 tool found (sha256sum, shasum or openssl).'
    label=$(machine_label)
    write_private "$data/pending" "site=$host
label=$label
secret=$secret" || finish "TokenLens: could not write $data/pending."

    link="https://$host/jira/settings/personal/apps/$TOKENLENS_APP_ID/$TOKENLENS_ENV_ID/connect/$hash/$(url_encode "$label")"
    current=
    if [ -f "$data/credential" ]; then
        current="
This machine is connected to $(file_value "$data/credential" site) now; connecting again replaces that."
    fi
    if open_browser "$link"; then
        opened="Opened $TOKENLENS_PAGE, in your browser. If it didn't open, open this link in a browser signed in to $host:"
    else
        opened="Open this link in a browser signed in to $host:"
    fi
    finish "TokenLens: connect $label to $host.$current

$opened
  $link

Click Connect there, then paste the command it shows here: /token-lens:connect tl1_..."
}

# revoke_previous: revokes the secret in the credential this machine has
# now (spec §6.1), if any and it isn't the new one, and prints a line for the
# success message. Run after activation, before the new credential replaces
# the old one. A failure never stops the connect, whose code is spent by
# now; the old credential is then kept in revoke-later/ for another try.
revoke_previous() {
    [ -f "$data/credential" ] || return 0
    [ "$(file_value "$data/credential" secret)" != "$secret" ] || return 0
    old_url=$(file_value "$data/credential" url)
    old_site=$(file_value "$data/credential" site)
    old_name="previous connection, to ${old_site:-its old site},"
    # 10 s: with /activate's 30 and one retry's 10, within the hook's 60.
    if old_status=$(revoke_credential "$data/credential" 10); then
        printf '\nIts %s is disconnected.\n' "$old_name"
        return 0
    fi
    case $old_status in
        damaged)
            printf "\nTokenLens couldn't disconnect its %s which may still be active: its credential here was damaged, so nothing was sent. Disconnect it from your connected computers in $TOKENLENS_PAGE there.\n" \
                "$old_name"
            return 0
            ;;
        unreadable) old_why="its credential here couldn't be read" ;;
        '' | 000) old_why="${old_url%%/public/*} couldn't be reached" ;;
        *) old_why="TokenLens answered HTTP $old_status" ;;
    esac
    if keep_for_revoke "$data/credential" "$data"; then
        printf "\nTokenLens couldn't disconnect its %s which may still be active (%s). It kept that secret, and the next /token-lens:connect tries again.\n" \
            "$old_name" "$old_why"
    else
        printf "\nTokenLens couldn't disconnect its %s which may still be active (%s). Disconnect it from your connected computers in $TOKENLENS_PAGE there.\n" \
            "$old_name" "$old_why"
    fi
}

# undo_activation: revokes the secret just activated, when its credential
# can't be put in place, so no active Connection is left that no machine
# holds. Prints how that went, for the message.
undo_activation() {
    rm -f "$data/credential.new"
    case $(post_bearer "$secret" "$url/revoke" '{}' 10) in
        200 | 401 | 404) printf 'so the new connection was undone' ;;
        *)
            printf "and the new connection couldn't be undone, so it may still be active: disconnect %s from your connected computers in $TOKENLENS_PAGE on %s" \
                "$label" "$host"
            ;;
    esac
}

# backfill_line: a line for the success message, counting the transcript
# files the mod will send under the new credential (spec §5.2): each session's
# main transcript and its subagents' files, changed in the last 30 days, under
# ${CLAUDE_CONFIG_DIR:-~/.claude}/projects, as the mod's sweep reads them. sh
# can't count records without parsing JSON, so it counts files.
backfill_line() {
    projects="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects"
    count=0
    if [ -d "$projects" ]; then
        count=$({
            find "$projects" -mindepth 2 -maxdepth 2 -type f -name '*.jsonl' -mtime -30
            find "$projects" -mindepth 4 -maxdepth 4 -type f -path '*/subagents/*.jsonl' -mtime -30
        } 2>/dev/null | wc -l | tr -d ' ')
    fi
    case $count in
        '' | 0) printf 'Backfill: no transcripts from the last 30 days on this machine.' ;;
        1) printf 'Backfill: the usage in 1 transcript file from the last 30 days on this machine goes to %s, from your next turn or session start.' "$host" ;;
        *) printf 'Backfill: the usage in %s transcript files from the last 30 days on this machine goes to %s, from your next turn or session start.' "$count" "$host" ;;
    esac
}

# connected: after /activate's 200. The new credential is written beside the
# old one first, so a folder it can't be written to is found before anything
# is revoked; it replaces the old one last.
connected() {
    write_private "$data/credential.new" "url=$url
secret=$secret
site=$host
label=$label" || {
        undone=$(undo_activation)
        finish "TokenLens: could not write $data/credential, $undone. This machine's connection is as it was. Check that folder, then run /token-lens:connect <site> again."
    }
    # The kept secret first, so one this run keeps isn't tried twice at once.
    retried=$(retry_kept_revocation "$data" 10)
    previous=$(revoke_previous)
    mv -f "$data/credential.new" "$data/credential" 2>/dev/null || {
        undone=$(undo_activation)
        finish "TokenLens: could not write $data/credential, $undone.$previous$retried
Check that folder, then run /token-lens:connect <site> again."
    }
    rm -f "$data/pending"
    finish "TokenLens: connected $label to $host. Usage records sent from this machine count as yours there.
$(backfill_line)$previous$retried

$(fields_text)
See what is sent with /token-lens:status; keep a repository out with /token-lens:exclude."
}

# activate CODE: step 3, activating S with the code's nonce.
activate() {
    again="Click Connect again in $TOKENLENS_PAGE for a new code, or run /token-lens:connect <site> to start over."
    code_body=${1#tl1_}
    is_base64url "$code_body" || finish "TokenLens: that isn't a whole connect code. Copy it again from $TOKENLENS_PAGE."
    payload=$(base64url_decode "$code_body") ||
        finish "TokenLens: that isn't a whole connect code. Copy it again from $TOKENLENS_PAGE."
    # One line, one space: the URL, then the nonce.
    case $payload in
        *"$nl"* | *' '*' '*) payload= ;;
    esac
    case $payload in
        ?*' '?*) ;;
        *) finish "TokenLens: that isn't a whole connect code. Copy it again from $TOKENLENS_PAGE." ;;
    esac
    url=${payload% *}
    nonce=${payload##* }
    if ! is_trigger_url "$url" || ! is_base64url "$nonce" || [ ${#nonce} -gt 64 ]; then
        finish "TokenLens: this code doesn't point at a TokenLens web trigger, so nothing was sent. Copy the code from $TOKENLENS_PAGE."
    fi

    [ -f "$data/pending" ] ||
        finish "TokenLens: run /token-lens:connect <site> on this machine first; the code works only with the secret it makes."
    secret=$(file_value "$data/pending" secret)
    host=$(file_value "$data/pending" site)
    label=$(file_value "$data/pending" label)
    is_secret "$secret" ||
        finish "TokenLens: the secret in $data/pending is damaged. Run /token-lens:connect <site> again."
    command -v curl >/dev/null 2>&1 || finish 'TokenLens: connecting needs curl, and it is not on PATH.'

    status=$(post_bearer "$secret" "$url/activate" "{\"nonce\":\"$nonce\"}" 30)
    case $status in
        200) connected ;;
        401)
            finish "TokenLens refused this code: it was used already, it expired (codes last 10 minutes), or it was made for another run of /token-lens:connect.
$again"
            ;;
        404)
            finish "TokenLens isn't at the address in this code any more; the app may have been reinstalled.
$again"
            ;;
        400)
            finish 'TokenLens could not read the request. Update the token-lens plugin, then try again.'
            ;;
        503)
            finish 'TokenLens is busy updating. Paste the same code again in a minute (it works for 10 minutes).'
            ;;
        '' | 000)
            finish "TokenLens: couldn't reach ${url%%/public/*}. Check the network, then paste the same code again (it works for 10 minutes)."
            ;;
        *)
            finish "TokenLens answered HTTP $status. Paste the same code again (it works for 10 minutes).
If it keeps failing: $again"
            ;;
    esac
}

data=$(data_dir) ||
    finish 'TokenLens: Claude Code gave this hook no plugin data folder (CLAUDE_PLUGIN_DATA), so there is nowhere to keep the secret. Update Claude Code and try again.'
args=$(command_args) || finish "TokenLens: couldn't read that.

$USAGE"
case $args in
    '') finish "$USAGE" ;;
    *' '*) finish "TokenLens: give one site or one code.

$USAGE" ;;
    tl1_*) activate "$args" ;;
    *) start "$args" ;;
esac
