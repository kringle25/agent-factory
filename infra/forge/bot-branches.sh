#!/bin/sh
# Holds the factory's account to its own branches. Every other account is none
# of its business. The forge runs each file in `hooks/pre-receive.d` of a repo on
# a push, with the pusher's name; one that fails refuses the whole push.
[ "${GITEA_PUSHER_NAME:-}" = agent-bot ] || exit 0
refused=0
while read -r _ _ ref; do
  case "$ref" in
    refs/heads/agent/?* | refs/heads/wip/?*) ;;
    *)
      echo "agent-bot may push to agent/* and wip/* only, not to $ref" >&2
      refused=1
      ;;
  esac
done
exit "$refused"
