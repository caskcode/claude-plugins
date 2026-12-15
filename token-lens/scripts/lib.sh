# shellcheck shell=sh
# Shared by the TokenLens command hooks (spec §5.1). Sourced, never run.
#
# POSIX sh plus stock tools: no bash, no jq, no Node. The hooks never parse
# JSON (ADR 0003). The one value read from Claude Code's hook input is the
# command's arguments: `command_args`, a flat string, taken only when it
# holds no JSON escape at all, so nothing is ever unescaped. Anything a
# command accepts (a site, a URL, a connect code) needs no escape.

set -f
# Byte-wise ranges and cuts in every locale.
LC_ALL=C
export LC_ALL

nl='
'

# The ingest web trigger's URL (spec §6.1): a v2 web trigger, by installation
# id. No trailing slash: the platform answers one with its own 404.
TRIGGER_URL_UUID='[0-9a-f]\{8\}-[0-9a-f]\{4\}-[0-9a-f]\{4\}-[0-9a-f]\{4\}-[0-9a-f]\{12\}'
TRIGGER_URL_PATTERN="^https://$TRIGGER_URL_UUID\\.webtrigger\\.atlassian\\.app/public/[A-Za-z0-9_-]\\{1,\\}\$"

# is_trigger_url TEXT: whether TEXT, on one line, is an ingest web trigger's
# URL, the only place a secret is ever sent.
is_trigger_url() {
    case $1 in
        *"$nl"*) return 1 ;;
    esac
    printf '%s\n' "$1" | grep -q "$TRIGGER_URL_PATTERN"
}

# is_secret TEXT: whether TEXT is a secret as connect makes one: 43
# base64url characters, 256 bits.
is_secret() {
    [ ${#1} -eq 43 ] && is_base64url "$1"
}

# post_bearer SECRET URL BODY MAX_TIME: POSTs the JSON BODY to URL with
# `Authorization: Bearer SECRET`, giving up after MAX_TIME seconds, and
# prints the HTTP status: 000 or nothing when no answer came. The caller has
# checked URL with is_trigger_url.
#
# The bearer goes to curl on stdin as config, never in its arguments, where
# other users could read it in the process list. -q (first) keeps a
# ~/.curlrc from adding to the request; no -L: the secret goes to this URL
# or nowhere.
post_bearer() {
    printf 'header = "Authorization: Bearer %s"\n' "$1" |
        curl -q --config - --silent --output /dev/null --write-out '%{http_code}' \
            --max-time "$4" --proto =https --request POST \
            --header 'Content-Type: application/json' \
            --data-binary "$3" \
            -- "$2" 2>/dev/null
}

# revoke_credential FILE MAX_TIME: POSTs /revoke to the web trigger in the
# credential FILE, with that credential's secret as the bearer, giving up
# after MAX_TIME seconds. Prints what happened: the HTTP status (000 or
# nothing when no answer came), `unreadable`, or `damaged` when the file holds
# no URL and secret that may be sent, so nothing was. Succeeds when the
# secret authenticates nothing any more: 200, 401 (revoked already, as from
# the Connect or admin page) or 404 (the app is gone from that address).
revoke_credential() {
    if [ ! -r "$1" ]; then
        printf 'unreadable\n'
        return 1
    fi
    revoke_url=$(file_value "$1" url)
    revoke_secret=$(file_value "$1" secret)
    if ! is_secret "$revoke_secret" || ! is_trigger_url "$revoke_url"; then
        printf 'damaged\n'
        return 1
    fi
    revoke_status=$(post_bearer "$revoke_secret" "$revoke_url/revoke" '{}' "$2")
    printf '%s\n' "$revoke_status"
    case $revoke_status in
        200 | 401 | 404) return 0 ;;
    esac
    return 1
}

# keep_for_revoke FILE DIR: moves the credential FILE, whose revocation
# failed, into DIR/revoke-later (0700), so its secret isn't lost while its
# Connection may still be active; retry_kept_revocation tries it again.
keep_for_revoke() {
    (umask 077 && mkdir -p "$2/revoke-later") 2>/dev/null &&
        mv -f "$1" "$2/revoke-later/$(date -u +%Y%m%d%H%M%S)-$$" 2>/dev/null
}

# retry_kept_revocation DIR MAX_TIME: revokes the oldest secret kept in
# DIR/revoke-later, one per run so a hook stays within its timeout, and
# drops it when it authenticates nothing any more, or can never be sent.
# Prints a line for the developer when one was revoked.
retry_kept_revocation() {
    # shellcheck disable=SC2012 # the names are ours: a timestamp and a pid
    kept_name=$(ls "$1/revoke-later" 2>/dev/null | head -n 1)
    [ -n "$kept_name" ] || return 0
    kept="$1/revoke-later/$kept_name"
    kept_site=$(file_value "$kept" site)
    if kept_status=$(revoke_credential "$kept" "$2"); then
        rm -f "$kept"
        printf '\nAn earlier connection, to %s, that TokenLens could not disconnect before, is disconnected now.\n' \
            "${kept_site:-another site}"
    elif [ "$kept_status" = damaged ]; then
        rm -f "$kept"
    fi
    return 0
}

# finish MESSAGE: shows MESSAGE to the developer and blocks the command's
# expansion, so no model turn runs. Exit 2 makes Claude Code show stderr as
# the block's reason.
finish() {
    printf '%s\n' "$1" >&2
    exit 2
}

# command_args: the command's arguments from the hook input on stdin, with
# surrounding spaces trimmed. Fails when the input has no `command_args`
# string, or one holding a JSON escape (a quote, a backslash, a control
# character), since those are never a site or a code.
command_args() {
    hook_input=$(tr '\n\r' '  ')
    hook_args=$(printf '%s\n' "$hook_input" |
        sed -n 's/.*"command_args"[[:space:]]*:[[:space:]]*"\([^"\\]*\)".*/[\1]/p')
    case $hook_args in
        \[*\]) ;;
        *) return 1 ;;
    esac
    # Escaped: dash reads a bare `[` as the start of a bracket expression.
    hook_args=${hook_args#\[}
    hook_args=${hook_args%\]}
    # Trimmed: leading, then trailing spaces.
    hook_args=${hook_args#"${hook_args%%[! ]*}"}
    hook_args=${hook_args%"${hook_args##*[! ]}"}
    printf '%s\n' "$hook_args"
}

# data_dir: the plugin's data folder (${CLAUDE_PLUGIN_DATA}), made if
# missing. Fails without an absolute path, or when it can't be made.
data_dir() {
    case ${CLAUDE_PLUGIN_DATA:-} in
        /*) ;;
        *) return 1 ;;
    esac
    mkdir -p "$CLAUDE_PLUGIN_DATA" 2>/dev/null || return 1
    printf '%s\n' "${CLAUDE_PLUGIN_DATA%/}"
}

# base64url: stdin's base64 as unpadded base64url, on one line.
base64url() {
    tr '+/' '-_' | tr -d '=\n'
}

# new_secret: a 256-bit secret, unpadded base64url (43 characters).
new_secret() {
    dd if=/dev/urandom bs=32 count=1 2>/dev/null | base64 | base64url
}

# sha256_hex: the SHA-256 of stdin, in hex, from whichever tool there is.
sha256_hex() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum | cut -d ' ' -f 1
    elif command -v shasum >/dev/null 2>&1; then
        shasum -a 256 | cut -d ' ' -f 1
    elif command -v openssl >/dev/null 2>&1; then
        openssl dgst -sha256 -r | cut -d ' ' -f 1
    else
        return 1
    fi
}

# hex_to_bytes: a hex string on stdin as raw bytes on stdout (no xxd).
hex_to_bytes() {
    hex_rest=$(tr -d ' \n')
    hex_out=
    while [ -n "$hex_rest" ]; do
        hex_pair=${hex_rest%"${hex_rest#??}"}
        hex_rest=${hex_rest#??}
        hex_out="$hex_out\\$(printf '%o' "$((0x$hex_pair))")"
    done
    # shellcheck disable=SC2059 # the format is the octal escapes built here
    printf "$hex_out"
}

# secret_hash TEXT: base64url(SHA-256(TEXT)), unpadded: of the secret's text,
# as the app hashes the bearer it receives (TL-10). Fails without a hashing
# tool, or if the result isn't 43 characters.
secret_hash() {
    secret_hash_hex=$(printf '%s' "$1" | sha256_hex) || return 1
    secret_hash_out=$(printf '%s' "$secret_hash_hex" | hex_to_bytes | base64 | base64url)
    [ ${#secret_hash_out} -eq 43 ] || return 1
    printf '%s\n' "$secret_hash_out"
}

# is_base64url TEXT: whether TEXT is non-empty unpadded base64url.
is_base64url() {
    case $1 in
        '' | *[!A-Za-z0-9_-]*) return 1 ;;
    esac
    return 0
}

# base64url_decode TEXT: the bytes unpadded base64url TEXT encodes, NUL
# bytes dropped. Fails on a length no encoding has.
base64url_decode() {
    decode_in=$(printf '%s' "$1" | tr '_-' '/+')
    case $((${#decode_in} % 4)) in
        0) ;;
        2) decode_in="$decode_in==" ;;
        3) decode_in="$decode_in=" ;;
        *) return 1 ;;
    esac
    # GNU and current macOS take -d; older macOS only -D.
    if printf 'YQ==\n' | base64 -d >/dev/null 2>&1; then
        printf '%s\n' "$decode_in" | base64 -d 2>/dev/null | tr -d '\000'
    else
        printf '%s\n' "$decode_in" | base64 -D 2>/dev/null | tr -d '\000'
    fi
}

# utf8_prefix MAX: the longest run of whole UTF-8 characters from the start
# of stdin that fits in MAX bytes. A byte that starts no valid sequence is
# dropped, so the result always decodes, whatever the cut.
utf8_prefix() {
    prefix_max=$1
    prefix_used=0
    prefix_out=
    prefix_need=0
    prefix_seq=
    prefix_seq_len=0
    for prefix_byte in $(od -An -v -tx1); do
        prefix_value=$((0x$prefix_byte))
        if [ "$prefix_need" -gt 0 ]; then
            if [ "$prefix_value" -ge 128 ] && [ "$prefix_value" -lt 192 ]; then
                prefix_seq="$prefix_seq\\$(printf '%o' "$prefix_value")"
                prefix_need=$((prefix_need - 1))
                [ "$prefix_need" -gt 0 ] && continue
                [ $((prefix_used + prefix_seq_len)) -le "$prefix_max" ] || break
                prefix_out=$prefix_out$prefix_seq
                prefix_used=$((prefix_used + prefix_seq_len))
                continue
            fi
            # A sequence cut short: drop it, and read this byte afresh.
            prefix_need=0
        fi
        if [ "$prefix_value" -lt 128 ]; then
            [ $((prefix_used + 1)) -le "$prefix_max" ] || break
            prefix_out="$prefix_out\\$(printf '%o' "$prefix_value")"
            prefix_used=$((prefix_used + 1))
            continue
        elif [ "$prefix_value" -ge 194 ] && [ "$prefix_value" -lt 224 ]; then
            prefix_need=1
        elif [ "$prefix_value" -ge 224 ] && [ "$prefix_value" -lt 240 ]; then
            prefix_need=2
        elif [ "$prefix_value" -ge 240 ] && [ "$prefix_value" -lt 245 ]; then
            prefix_need=3
        else
            continue
        fi
        prefix_seq="\\$(printf '%o' "$prefix_value")"
        prefix_seq_len=$((prefix_need + 1))
    done
    # shellcheck disable=SC2059 # the format is the octal escapes built here
    printf "$prefix_out"
}

# url_encode TEXT: TEXT with every byte outside A-Z a-z 0-9 . _ ~ - as %XX.
url_encode() {
    encode_rest=$1
    encode_out=
    while [ -n "$encode_rest" ]; do
        encode_char=${encode_rest%"${encode_rest#?}"}
        encode_rest=${encode_rest#?}
        case $encode_char in
            [A-Za-z0-9._~-]) encode_out=$encode_out$encode_char ;;
            *)
                encode_hex=$(printf '%s' "$encode_char" | od -An -tx1 | tr -d ' \n' | tr 'a-f' 'A-F')
                encode_out=$encode_out%$encode_hex
                ;;
        esac
    done
    printf '%s\n' "$encode_out"
}

# file_value FILE NAME: the value of the first `NAME=` line in FILE, a plain
# file the hooks or the mod write.
file_value() {
    sed -n "s/^$2=//p" "$1" 2>/dev/null | head -n 1
}

# write_private FILE CONTENT: replaces FILE with CONTENT, readable by its
# owner only (0600), through a temporary file in the same folder, so a
# reader never sees half of it.
write_private() {
    write_tmp="$1.tmp.$$"
    if (umask 077 && printf '%s\n' "$2" >"$write_tmp") 2>/dev/null &&
        chmod 600 "$write_tmp" 2>/dev/null &&
        mv -f "$write_tmp" "$1" 2>/dev/null; then
        return 0
    fi
    rm -f "$write_tmp" 2>/dev/null
    return 1
}

# fields_text: what the Collector sends and what it never sends (spec §4.1,
# §4.2, §5.7), by the names on the wire. /token-lens:connect and
# /token-lens:status print it, and the README (TL-48) should repeat it.
fields_text() {
    printf '%s\n' \
        'Fields sent, for each model call (a Usage record): id, occurred_at, tool, tool_version, model, speed, input_tokens, output_tokens, cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens, web_search_requests, skill, session_id, agent_id, repository (host/owner/name of the git origin, with no credentials), branch.' \
        'For each use of a skill (a Skill invocation): id, skill, occurred_at, session_id, agent_id, branch.' \
        'Never sent: prompts, responses, code or file contents, file paths, tool inputs and outputs, skill arguments, or the directory a session runs in.'
}

# session_repository DATA: the repository of the session running the
# command, as the mod stores it in DATA/sessions/<id>/repository (spec
# §5.4): its normalized origin, or nothing outside git. The session is
# CLAUDE_CODE_SESSION_ID, which Claude Code gives every command hook. The
# mod resolves it off the session.start hook, so a command typed at once may
# come first: this waits for it up to 3 s. Fails with 2 without a usable
# session id, 3 while the mod hasn't stored it, 4 when what is stored is no
# repository the mod would write.
session_repository() {
    repo_session=${CLAUDE_CODE_SESSION_ID:-}
    case $repo_session in
        '' | *[!A-Za-z0-9_-]*) return 2 ;;
    esac
    repo_file="$1/sessions/$repo_session/repository"
    repo_waited=0
    while [ ! -f "$repo_file" ]; do
        [ "$repo_waited" -lt 3 ] || return 3
        sleep 1
        repo_waited=$((repo_waited + 1))
    done
    repo_value=$(head -n 1 "$repo_file" 2>/dev/null)
    # As the mod writes it: no spaces, no `#`, within the column's 255.
    case $repo_value in
        *[[:space:]#]*) return 4 ;;
    esac
    [ ${#repo_value} -le 255 ] || return 4
    printf '%s\n' "$repo_value"
}

# command_repository DATA COMMAND: the repository /token-lens:COMMAND
# (exclude or include) acts on, the session's. When there is none to act
# on, it shows why and exits 2, as finish does; called in a command
# substitution, that ends only the substitution, so the caller adds
# `|| exit 2`.
command_repository() {
    command_repo=$(session_repository "$1")
    case $? in
        0) ;;
        2) finish "TokenLens: Claude Code gave this hook no session id (CLAUDE_CODE_SESSION_ID), so it can't tell which repository to $2. Nothing changed. Update Claude Code and try again." ;;
        3) finish "TokenLens doesn't know this session's repository yet, so nothing changed. Try /token-lens:$2 again in a moment; if it keeps saying this, check that the token-lens plugin is enabled (/plugin)." ;;
        *) finish "TokenLens: this session's repository, as TokenLens stored it, can't be read, so nothing changed. Delete $1/sessions/$CLAUDE_CODE_SESSION_ID and start a new session." ;;
    esac
    [ -n "$command_repo" ] ||
        finish "TokenLens: this session isn't in a git repository with a hosted origin, so there is no repository to $2. Its usage is sent with no repository, and counts as Unattributed."
    printf '%s\n' "$command_repo"
}

# utc_now: the time now, UTC, to the second, as the exclusions list holds
# times (2026-12-15T10:02:03Z).
utc_now() {
    date -u +%Y-%m-%dT%H:%M:%SZ
}

# EXCLUSIONS_HEADER: the first line of the exclusions list.
EXCLUSIONS_HEADER='# TokenLens exclusions: one line per window, the repository, when it was excluded, and when it was included again (UTC). /token-lens:exclude and /token-lens:include write it; usage inside a window is never sent.'

# EXCLUSIONS_AWK: how every hook reads a line of the exclusions list, as the
# mod's parseExclusions does (common/src/collector/exclusions.ts): fields
# separated by spaces, `#` starting a comment, fields after the third
# ignored, and a time only in the one UTC form sh writes. Before the
# program it starts, it sets `line` (the line as it was), `repo`, `from`
# (`-` when it can't be read: the window reaches back to the start) and
# `until` (`-` while the window is open, also when its time can't be read).
# shellcheck disable=SC2016 # an awk program: its $ are awk's
EXCLUSIONS_AWK='
function list_time(t) {
    return t ~ /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9](\.[0-9]|\.[0-9][0-9]|\.[0-9][0-9][0-9])?Z$/
}
{
    line = $0
    sub(/#.*/, "")
    repo = $1
    from = list_time($2) ? $2 : "-"
    until = list_time($3) ? $3 : "-"
}
'

# exclusion_windows FILE: the windows in the exclusions list FILE, one per
# line, `<repository> <from> <until>`, read by EXCLUSIONS_AWK; none without
# the list.
exclusion_windows() {
    [ -f "$1" ] || return 0
    awk "$EXCLUSIONS_AWK"'NF > 0 { print repo, from, until }' "$1" 2>/dev/null
}

# open_exclusion FILE REPOSITORY: the excluded-at time of REPOSITORY's open
# window in the exclusions list FILE (`-` when it can't be read); nothing
# when REPOSITORY isn't excluded now.
open_exclusion() {
    exclusion_windows "$1" |
        awk -v repository="$2" '$1 == repository && $3 == "-" { at = $2 } END { if (at != "") print at }'
}

# exclusions_lock DATA: takes DATA/exclusions.lock, a folder, so two
# commands never rewrite the exclusions list at once, and lets it go when
# the hook exits. A lock left for over a minute, by a hook that died, is
# taken over: moved aside first, so of two waiters only one takes it, and
# put back when what was moved turns out to be a fresh lock another waiter
# took meanwhile. When the lock can't be had within about 5 s, it shows why
# and exits 2, as finish does.
exclusions_lock() {
    lock_dir="$1/exclusions.lock"
    lock_tries=0
    until mkdir "$lock_dir" 2>/dev/null; do
        lock_tries=$((lock_tries + 1))
        [ "$lock_tries" -le 5 ] ||
            finish 'TokenLens: another /token-lens:exclude or /token-lens:include is changing the exclusions. Try again in a moment.'
        if [ -n "$(find "$lock_dir" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then
            if mv "$lock_dir" "$lock_dir.$$" 2>/dev/null; then
                [ -n "$(find "$lock_dir.$$" -maxdepth 0 -mmin +1 2>/dev/null)" ] ||
                    mkdir "$lock_dir" 2>/dev/null
                rmdir "$lock_dir.$$" 2>/dev/null
            fi
        else
            sleep 1
        fi
    done
    # lock_dir, a global, names this lock until the hook exits.
    trap 'rmdir "$lock_dir" 2>/dev/null' EXIT
}

# rewrite_exclusions FILE AWK_PROGRAM [ARG...]: replaces the exclusions list
# FILE with what the awk program prints from it, run after EXCLUSIONS_AWK
# (given the header when the list is new), through a temporary file in the
# same folder, so the mod never reads half of it. Run under exclusions_lock.
rewrite_exclusions() {
    rewrite_file=$1
    rewrite_program=$2
    shift 2
    rewrite_tmp="$rewrite_file.tmp.$$"
    if [ -f "$rewrite_file" ]; then
        rewrite_source=$rewrite_file
    else
        rewrite_source=/dev/null
    fi
    if (umask 077 && {
        [ -f "$rewrite_file" ] || printf '%s\n' "$EXCLUSIONS_HEADER"
        awk "$@" "$EXCLUSIONS_AWK$rewrite_program" "$rewrite_source"
    } >"$rewrite_tmp") 2>/dev/null &&
        mv -f "$rewrite_tmp" "$rewrite_file" 2>/dev/null; then
        return 0
    fi
    rm -f "$rewrite_tmp" 2>/dev/null
    return 1
}

# utc_shown TIME: a list's time as status shows it, `2026-12-15 10:02 UTC`.
utc_shown() {
    case $1 in
        [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]*)
            printf '%s %s UTC\n' "$(printf '%s' "$1" | cut -c 1-10)" "$(printf '%s' "$1" | cut -c 12-16)"
            ;;
        *) printf 'an unknown time\n' ;;
    esac
}
