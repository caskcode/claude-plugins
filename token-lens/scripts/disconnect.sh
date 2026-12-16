#!/bin/sh
# /token-lens:disconnect (spec §6.2), run by a UserPromptExpansion hook that
# always blocks the expansion, so no model turn runs.
#
# POSTs /revoke to the credential's web trigger with `Authorization: Bearer
# S`, which marks this machine's Connection revoked, then deletes the
# credential, ${CLAUDE_PLUGIN_DATA}/credential. Records already sent stay.
#
# The credential goes only when the Connection authenticates nothing any
# more: on 200, on 401 (revoked already, as from the Connect or admin page)
# and on 404 (the app is gone from that address); or when it is damaged, so
# it can never be sent. On any other answer, or none, it stays: it is then
# the only way to revoke from here. Then it tries one secret an earlier
# connect couldn't revoke (revoke-later/) again.
#
# Takes no arguments, and reads nothing from the hook's input.
#
# shellcheck shell=sh

here=$(dirname "$0")
# shellcheck source=app.sh
. "$here/app.sh"
# shellcheck source=lib.sh
. "$here/lib.sh"

data=$(data_dir) ||
    finish 'TokenLens: Claude Code gave this hook no plugin data folder (CLAUDE_PLUGIN_DATA), so there is no credential to find. Update Claude Code and try again.'
credential="$data/credential"

[ -f "$credential" ] ||
    finish "TokenLens: this machine isn't connected, so there is nothing to disconnect."
[ -r "$credential" ] ||
    finish "TokenLens: couldn't read $credential, so nothing was disconnected. Make it readable, then run /token-lens:disconnect again."
command -v curl >/dev/null 2>&1 ||
    finish 'TokenLens: disconnecting needs curl, and it is not on PATH. This machine is still connected.'

url=$(file_value "$credential" url)
site=$(file_value "$credential" site)
label=$(file_value "$credential" label)
site=${site:-its Jira site}
label=${label:-this machine}

# finish_deleting MESSAGE: deletes the credential, then finishes with
# MESSAGE, and a line for an earlier secret revoked now, if any.
finish_deleting() {
    retried=$(retry_kept_revocation "$data" 10)
    rm -f "$credential" 2>/dev/null && [ ! -e "$credential" ] ||
        finish "$1
But TokenLens could not delete $credential; delete it yourself.$retried"
    finish "$1$retried"
}

# 30 s, then one retry's 10, within the hook's 60.
status=$(revoke_credential "$credential" 30)
case $status in
    200)
        finish_deleting "TokenLens: disconnected $label from $site. Records already sent stay there; this machine sends no more."
        ;;
    401)
        finish_deleting "TokenLens: $label was disconnected already, as from TokenLens's Connect or admin page on $site. Removed its credential here; records already sent stay there."
        ;;
    404)
        finish_deleting "TokenLens isn't at its address any more (the app may have been uninstalled from $site), so $label can't send there. Removed its credential here."
        ;;
    damaged)
        # It can't be sent safely, and nothing on this machine can use it.
        finish_deleting "TokenLens: this machine's credential was damaged, so it was deleted without telling $site. If $label is still listed among your connected computers in $TOKENLENS_PAGE on $site, disconnect it there."
        ;;
    400)
        finish 'TokenLens could not read the request. Update the token-lens plugin, then run /token-lens:disconnect again. This machine is still connected.'
        ;;
    503)
        finish 'TokenLens is busy updating. Run /token-lens:disconnect again in a minute. This machine is still connected.'
        ;;
    '' | 000)
        finish "TokenLens: couldn't reach ${url%%/public/*}. Check the network, then run /token-lens:disconnect again. This machine is still connected."
        ;;
    *)
        finish "TokenLens answered HTTP $status. Run /token-lens:disconnect again. This machine is still connected."
        ;;
esac
