#!/usr/bin/env bash
# PreToolUse hook (filtered by `if: Bash(git push *)`): block pushes to
# protected branches (main/master/production). Defense-in-depth alongside
# permissions.deny and auto mode's classifier. Reads the command from stdin JSON.
set -uo pipefail

input="$(cat 2>/dev/null || true)"
cmd="$(printf '%s' "$input" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write((JSON.parse(s).tool_input||{}).command||"")}catch(e){process.stdout.write("")}})' 2>/dev/null || true)"

# Only inspect git push commands.
case "$cmd" in
  *git*push*) ;;
  *) exit 0 ;;
esac

# Block when the push target (last token / refspec) is a protected branch.
last="$(printf '%s' "$cmd" | awk '{print $NF}')"
case "$last" in
  main|master|production|prod|origin/main|origin/master|*:main|*:master|*:production)
    cat <<'JSON'
{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Pushing to a protected branch (main/master/production) is blocked. Push your feature branch and open a PR instead."}}
JSON
    exit 0
    ;;
esac
exit 0
