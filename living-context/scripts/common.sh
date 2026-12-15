# shellcheck shell=sh
# Shared by the Living Context command hooks (spec §12.2). Sourced, never run.
#
# POSIX sh plus git: no jq, no bash. Each hook reads Claude Code's hook JSON
# on stdin and keeps its state per agent: the main agent's in
# ${CLAUDE_PLUGIN_DATA}/sessions/<session_id>/, a sub-agent's, which shares
# its session's id, in .../sessions/<session_id>/agents/<agent_id>/. The
# session's Work item keys are the session's, in its own directory. A hook
# never fails the agent: any problem ends it quietly with status 0.

set -f
# Byte-wise ranges, so [A-Z] in a key and the session id's characters mean
# the same in every locale.
LC_ALL=C
export LC_ALL

soh=$(printf '\001')
# A Work item key, as an extended regular expression: SHOP-142.
key_pattern='[A-Z][A-Z0-9]+-[0-9]+'
tab=$(printf '\t')

# The hook's JSON on stdin, on one line: JSON strings hold no raw line
# breaks, so the only ones are between tokens.
read_input() {
    input=$(tr '\n\r' '  ')
}

# The hook's JSON with each string on a line of its own, so a key is a line
# `"name"`, then a line `:`, then its string value: no string's content can
# pass for a key, however it is escaped.
json_tokens() {
    printf '%s\n' "$input" | sed -E 's/"([^"\\]|\\.)*"/\
&\
/g'
}

# json_string NAME [WITHIN]: the first string value of field NAME, still
# JSON-escaped; empty when there is none. With WITHIN, only from field
# WITHIN on, as `tool_input`, so a field of the same name in `tool_response`
# is never taken for it.
json_string() {
    json_tokens | sed -n "/^\"${2:-$1}\"\$/,\$p" | sed -n "/^\"$1\"\$/{
n
/^[[:space:]]*:[[:space:]]*\$/!b
n
s/^\"\(.*\)\"\$/\1/p
q
}"
}

# json_literal NAME: the first non-string value (true, false, a number) of
# field NAME; empty when there is none or it is a string.
json_literal() {
    json_tokens | sed -n "/^\"$1\"\$/{
n
s/^[[:space:]]*:[[:space:]]*\([A-Za-z0-9.+-]*\).*/\1/p
q
}"
}

# Undoes the JSON escapes a path can carry (\\, \", \/, \t), in one pass.
json_unescape() {
    sed -e 's/\\\\/'"$soh"'/g' -e 's/\\"/"/g' -e 's/\\\//\//g' -e 's/\\t/'"$tab"'/g' \
        -e 's/'"$soh"'/\\/g'
}

# json_escape TEXT: TEXT as the inside of a JSON string.
json_escape() {
    printf '%s\n' "$1" | tr -d '\001-\010\013-\037' |
        sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/'"$tab"'/\\t/g' |
        sed -e ':a' -e '$!N' -e '$!ba' -e 's/\n/\\n/g'
}

# json_top_level NAME: the value of the top-level field NAME, as it is in the JSON:
# a string with its quotes and still escaped, a literal (true, null, a
# number), or just `{` or `[` for an object or array. Empty when the input
# has no such top-level field; a field of the same name inside another
# field's value, as in `tool_input`, is never taken for it.
json_top_level() {
    json_tokens | awk -v key="\"$1\"" '
function walk(text,    i, c) {
    for (i = 1; i <= length(text); i++) {
        c = substr(text, i, 1)
        if (c == "{" || c == "[") {
            depth++
        } else if (c == "}" || c == "]") {
            depth--
        }
    }
}
BEGIN { depth = 0; state = "seek" }
state == "value" { print; exit }
state == "key" && /^[ \t]*:/ {
    rest = $0
    sub(/^[ \t]*:[ \t]*/, "", rest)
    if (rest == "") {
        # A string, on the next line.
        state = "value"
        next
    }
    if (rest ~ /^[{[]/) {
        print substr(rest, 1, 1)
    } else {
        sub(/[], \t}].*$/, "", rest)
        print rest
    }
    exit
}
# A string equal to the name, but a value, not the key.
state == "key" { state = "seek" }
/^"/ {
    if (depth == 1 && $0 == key) {
        state = "key"
    }
    next
}
{ walk($0) }
'
}

# hook_input [main-agent|sub-agent]: reads the input and names the state
# directories, making and touching none. Sets $session, $agent (empty for the
# main agent), $sessions, $session_state (the session's directory, shared by
# its agents), $state (this agent's own: the session's for the main agent,
# agents/<agent_id>/ under it for a sub-agent) and $cwd, the input's `cwd`,
# empty when it isn't a directory. Fails, so the hook does nothing, without a
# plugin data directory, a usable session id, or with an `agent_id` that
# isn't a usable id: a sub-agent's state is never pooled with the main
# agent's. `main-agent`, for a hook only the main agent's input should reach,
# fails too for an input with an `agent_id`; `sub-agent` for one with none.
hook_input() {
    read_input
    case ${CLAUDE_PLUGIN_DATA:-} in
        /*) ;;
        *) return 1 ;;
    esac
    session=$(json_string session_id)
    case $session in
        '' | *[!A-Za-z0-9_-]*) return 1 ;;
    esac
    # Only a hook inside a sub-agent is sent an `agent_id`.
    agent=$(json_top_level agent_id)
    case $agent in
        '') ;;
        \"*\")
            agent=${agent#\"}
            agent=${agent%\"}
            case $agent in
                '' | *[!A-Za-z0-9_-]*) return 1 ;;
            esac
            ;;
        *) return 1 ;;
    esac
    case ${1:-}:$agent in
        main-agent:?* | sub-agent:) return 1 ;;
    esac
    sessions=${CLAUDE_PLUGIN_DATA%/}/sessions
    session_state=$sessions/$session
    state=$session_state${agent:+/agents/$agent}
    cwd=$(json_string cwd | json_unescape)
    [ -d "$cwd" ] || cwd=
    return 0
}

# hook_start [main-agent|sub-agent]: hook_input, for a hook that keeps state:
# also makes this agent's directory and marks the session in use, and takes
# the hook's own working directory for a `cwd` that isn't one. Fails as
# hook_input does, before it makes or touches any directory, or when it
# can't make this agent's.
hook_start() {
    hook_input "${1:-}" || return 1
    mkdir -p "$state" 2>/dev/null || return 1
    # A session in use, by any of its agents, is never one the 7-day cleanup
    # removes; it removes a session's directory whole, agents/ with it.
    touch "$session_state" 2>/dev/null
    [ -n "$cwd" ] || cwd=$PWD
    return 0
}

# mark NAME: makes this agent's state file NAME, quietly. Not with `:`: a
# failed redirection on a special builtin ends a POSIX shell.
mark() {
    printf '' 2>/dev/null >>"$state/$1"
}

# marked NAME: whether this agent's state file NAME exists.
marked() {
    [ -e "$state/$1" ]
}

# add_line FILE LINE: adds LINE to FILE, unless it is there already; fails
# when it was there, or can't be added.
add_line() {
    if grep -Fqx -- "$2" "$1" 2>/dev/null; then
        return 1
    fi
    printf '%s\n' "$2" 2>/dev/null >>"$1"
}

# note NAME LINE: adds LINE to this agent's state file NAME, as add_line.
note() {
    add_line "$state/$1" "$2"
}

# note_key KEY: adds Work item KEY to the session's `keys`, shared by all its
# agents, as add_line.
note_key() {
    add_line "$session_state/keys" "$1"
}

# has_keys: whether the session has noted any Work item key.
has_keys() {
    [ -s "$session_state/keys" ]
}

# session_keys: the Work item keys the session noted, one per line, in the
# order it noted them; nothing when it noted none.
session_keys() {
    grep -E "^$key_pattern\$" "$session_state/keys" 2>/dev/null
}

# add_context EVENT TEXT: adds TEXT to the agent's context, as the JSON
# output Claude Code reads for EVENT's `additionalContext`.
add_context() {
    printf '{"hookSpecificOutput":{"hookEventName":"%s","additionalContext":"%s"}}\n' \
        "$1" "$(json_escape "$2")"
}

# remind_to_record REASON: blocks the running agent from stopping with
# REASON, at most once in that agent's state (its `stop-nudged`), when the
# session named a Work item and this agent edited files but recorded nothing.
# Never while the agent is already continuing for a stop hook, nor when it
# can't tell, nor when it can't note that it asked.
remind_to_record() {
    [ "$(json_literal stop_hook_active)" = false ] || return 0
    has_keys || return 0
    marked edited || return 0
    ! marked recorded || return 0
    ! marked stop-nudged || return 0
    mark stop-nudged || return 0
    printf '{"decision":"block","reason":"%s"}\n' "$(json_escape "$1")"
}

# has_git: whether git is there to ask.
has_git() {
    command -v git >/dev/null 2>&1
}

# percent_decode TEXT: TEXT with each %XX of a printable ASCII character
# decoded, as the app decodes a URL's path. Any other % is left, and fails
# the repository check, as the app's does.
percent_decode() {
    decode_rest=$1
    decode_done=
    while :; do
        case $decode_rest in
            *%[2-7][0-9A-Fa-f]*) ;;
            *) break ;;
        esac
        decode_head=${decode_rest%%%[2-7][0-9A-Fa-f]*}
        decode_rest=${decode_rest#"$decode_head"%}
        decode_hex=${decode_rest%"${decode_rest#??}"}
        decode_rest=${decode_rest#??}
        # shellcheck disable=SC2059 # the format is the octal escape built here
        decode_done=$decode_done$decode_head$(printf "\\$(printf '%03o' "0x$decode_hex")")
    done
    printf '%s\n' "$decode_done$decode_rest"
}

# normalize_remote URL: a git remote as owner/name, as the app reads one
# (spec §4.3, backend/src/api/code-path.ts): scheme, user, host and .git
# removed, lowercased. Empty for a remote that is a local path.
normalize_remote() {
    remote=$1
    case $remote in
        [Ff][Ii][Ll][Ee]://*) return 0 ;;
        [A-Za-z]*://*)
            remote_path=${remote#*://}
            case $remote_path in
                */*) remote_path=${remote_path#*/} ;;
                *) return 0 ;;
            esac
            remote_path=$(percent_decode "${remote_path%%[?#]*}")
            ;;
        /* | '~'* | .* | [A-Za-z]:[\\/]*) return 0 ;;
        *:*)
            remote_host=${remote%%:*}
            case $remote_host in
                '' | */* | *[[:space:]]*) remote_path=$remote ;;
                *) remote_path=${remote#*:} ;;
            esac
            ;;
        *) remote_path=$remote ;;
    esac
    remote_path=$(printf '%s\n' "$remote_path" | tr '[:upper:]' '[:lower:]' | sed -e 's:/*$::' -e 's:\.git$::')
    remote_path=${remote_path#/}
    # `github.com/owner/name` with no scheme: the host goes too.
    remote_first=${remote_path%%/*}
    remote_rest=${remote_path#*/}
    case $remote_first in
        *.*) case $remote_rest in */*) remote_path=$remote_rest ;; esac ;;
    esac
    case /$remote_path/ in
        *//* | */./* | */../*) return 0 ;;
    esac
    case $remote_path in
        *[!a-z0-9_./-]*) return 0 ;;
        */*) printf '%s\n' "$remote_path" ;;
    esac
}

# repository_of DIR: the repository DIR is in, as owner/name from its
# `origin`; empty outside git or without a remote one.
repository_of() {
    has_git || return 0
    remote=$(git -C "$1" remote get-url origin 2>/dev/null) || return 0
    normalize_remote "$remote"
}
