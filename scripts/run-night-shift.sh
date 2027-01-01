#!/usr/bin/env bash
# NightShift Gatekeeper watchdog: keep the crew on shift for NS_SHIFT_SECONDS (default 6 h).
#
#   tmux new -d -s nightshift 'scripts/run-night-shift.sh'
#
# * starts an epoch, waits for it, sleeps NS_PATROL_INTERVAL, starts the next one
# * exit 137 (SIGKILL / OOM killer / power-cut drill): wait 5 s, then `resume` from the
#   last Omega checkpoint of the same run directory
# * any other non-zero exit: wait 5 s, resume; after 3 failed resumes in a row, give the
#   epoch up (it stays on disk, escalated in its report) and start a fresh one
# * NS_DRILL_KILL_AT_SEC=10800 arms one planned `kill -9` for the next in-flight repair
# * every line of runs/night-shift.log carries an ISO-8601 UTC timestamp; runs/events.jsonl
#   gets one JSON line per watchdog decision
# No epoch starts after the deadline; an epoch already running is allowed to finish.
set -uo pipefail
export PATH="$HOME/.local/bin:$PATH"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SHIFT_SECONDS="${NS_SHIFT_SECONDS:-21600}"
PATROL_INTERVAL="${NS_PATROL_INTERVAL:-1800}"
RESTART_DELAY="${NS_RESTART_DELAY:-5}"
LOG_DIR="${NS_LOG_DIR:-$ROOT/runs}"
DRILL_KILL_AT="${NS_DRILL_KILL_AT_SEC:-}"
DRILL_POLL_MS="${NS_DRILL_POLL_MS:-200}"
NODE="${NODE:-node}"
LOG="$LOG_DIR/night-shift.log"
EVENTS="$LOG_DIR/events.jsonl"
mkdir -p "$LOG_DIR"

ts() { date -u +%Y-%m-%dT%H:%M:%SZ; }
ts_at() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -r "$1" +%Y-%m-%dT%H:%M:%SZ; } # GNU, then BSD/macOS
log() { printf '%s [watchdog] %s\n' "$(ts)" "$*" | tee -a "$LOG"; }
event() { # kind, run_dir, extra-json-fields
  local line
  line=$(printf '{"ts":"%s","kind":"%s","pid":%s%s}' "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$1" "$$" "${3:+,$3}")
  printf '%s\n' "$line" >>"$EVENTS"
  [[ -n "${2:-}" && -d "$2" ]] && printf '%s\n' "$line" >>"$2/events.jsonl"
}

START_EPOCH=$(date +%s)
DEADLINE=$((START_EPOCH + SHIFT_SECONDS))
DRILL_DONE=0
log "shift started: ${SHIFT_SECONDS}s until $(ts_at "$DEADLINE"), patrol every ${PATROL_INTERVAL}s, log dir ${LOG_DIR#"$ROOT"/}"
[[ -n "$DRILL_KILL_AT" ]] && log "planned SIGKILL drill armed at +${DRILL_KILL_AT}s"

run_dir=""
mode="start"
failures=0
while :; do
  now=$(date +%s)
  if [[ "$mode" == "start" ]]; then
    if [[ "$now" -ge "$DEADLINE" ]]; then break; fi
    run_dir="$LOG_DIR/$(date -u +ep-%Y%m%dT%H%M%SZ)"
    if [[ -e "$run_dir" || -L "$run_dir" ]]; then run_dir=$(mktemp -d "$run_dir-XXXXXX") || exit 1; fi
    failures=0
  fi
  log "$mode ${run_dir#"$ROOT"/}"
  # node runs as the direct background job (output timestamped through a process
  # substitution), so `wait` returns its real exit status: 137 after SIGKILL.
  NS_EPOCH_ID="$(basename "$run_dir")" "$NODE" "$ROOT/src/cli.mjs" "$mode" --run-dir "$run_dir" \
    > >(while IFS= read -r line; do printf '%s %s\n' "$(ts)" "$line"; done >>"$LOG") 2>&1 &
  child=$!
  [[ "$mode" == "resume" ]] && event watchdog.restart "$run_dir" "\"command\":\"resume\""
  drill_pid=""
  if [[ -n "$DRILL_KILL_AT" && "$DRILL_DONE" == 0 ]]; then
    ( if "$NODE" "$ROOT/scripts/wait-for-drill.mjs" "$run_dir" "$child" \
        "$((START_EPOCH + DRILL_KILL_AT))" "$DRILL_POLL_MS" >>"$LOG" 2>&1; then
        log "planned drill: kill -9 $child"
        event drill.kill "$run_dir" "\"targetPid\":$child"
        exit 0
      fi
      exit 1 ) &
    drill_pid=$!
  fi
  wait "$child"; code=$?
  planned=false
  if [[ -n "$drill_pid" ]] && wait "$drill_pid"; then
    DRILL_DONE=1
    planned=true
  fi
  event watchdog.exit "$run_dir" "\"exitCode\":$code,\"childPid\":$child"
  if [[ "$code" == 0 ]]; then
    log "epoch finished cleanly: ${run_dir#"$ROOT"/}"
    mode="start"
    remaining=$((DEADLINE - $(date +%s)))
    [[ "$remaining" -le 0 ]] && break
    nap=$(( PATROL_INTERVAL < remaining ? PATROL_INTERVAL : remaining ))
    log "next patrol in ${nap}s"
    sleep "$nap"
  elif [[ "$code" == 137 ]]; then
    log "exit 137 (SIGKILL) from pid $child; resuming in ${RESTART_DELAY}s"
    event process.killed "$run_dir" "\"childPid\":$child,\"signal\":\"SIGKILL\",\"exitCode\":137,\"planned\":$planned"
    sleep "$RESTART_DELAY"
    mode="resume"
  else
    failures=$((failures + 1))
    if [[ "$failures" -ge 3 ]]; then
      log "exit $code; ${failures} failed attempts on ${run_dir#"$ROOT"/}: leaving it for the morning report, starting a fresh epoch"
      "$NODE" "$ROOT/src/cli.mjs" report --run-dir "$run_dir" >>"$LOG" 2>&1
      mode="start"
    else
      log "exit $code; resuming in ${RESTART_DELAY}s (attempt $failures)"
      sleep "$RESTART_DELAY"
      mode="resume"
    fi
  fi
done
log "shift over after $(( $(date +%s) - START_EPOCH ))s"
