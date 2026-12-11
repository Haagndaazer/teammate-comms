#!/bin/sh
mode="$1"
missing="Teammate Comms notice: this plugin cannot run on this computer because uv was not found, so this session is not woken for mail and attachments are not saved. Tell your user to install uv from https://docs.astral.sh/uv/ , check that uv --version works in a new terminal, then restart this session."
failed="Teammate Comms notice: this plugin cannot run on this computer because uv could not start Python, so this session is not woken for mail and attachments are not saved. Tell your user to run uv python install in a terminal, check that it succeeds, then restart this session."

report() {
  case "$mode" in
    listen-start|register|attachments|code)
      printf '%s\n' "$1" >&2
      exit 2 ;;
    codex-start)
      printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"%s"}}\n' "$1"
      exit 0 ;;
    codex-register|codex-attachments|codex-code)
      printf '{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"%s"}}\n' "$1"
      exit 0 ;;
    *)
      exit 0 ;;
  esac
}

command -v uv >/dev/null 2>&1 || report "$missing"
{ uv run --no-project python "$(dirname -- "$0")/launch.py" "$mode" <&3 3<&- & } 3<&0
child=$!
trap 'kill "$child" 2>/dev/null' TERM INT HUP
wait "$child"
code=$?
trap - TERM INT HUP
[ "$code" -eq 75 ] && exit 2
[ "$code" -eq 2 ] && report "$failed"
exit "$code"
