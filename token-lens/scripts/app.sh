# Sourced by the plugin's hooks. Which Forge app and environment the Connect
# page is on (spec §3, §6.1). The plugin has one build for every environment,
# so production's are constants here; development and worktree environments
# override them from the shell Claude Code starts in. The ingest web trigger's
# URL arrives in the connect code, so nothing else needs the environment.
#
# shellcheck shell=sh
TOKENLENS_APP_ID="${TOKENLENS_APP_ID:-f3f19ddf-2450-43b3-8a32-0f93659d5c08}"
TOKENLENS_ENV_ID="${TOKENLENS_ENV_ID:-f8eb1be3-e1fb-43b3-89d9-5aff809db929}"
