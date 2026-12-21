# Unattended 6-hour night shift — 2026-12-21 (UTC), with a real pull-the-plug

Committed copy of the live run (the working `runs/` folder is git-ignored). Live Tirion fixer, live SonarQube Cloud gate.

- `night-shift.log` — 02:45:01Z "shift started" → 08:45:01Z "shift over after 21600s". 10 patrol epochs, all succeeded. Nobody touched the machine.
- **Pull-the-plug, during the shift:** at 05:54:12Z the watchdog sent `kill -9` to epoch `ep-20261221T055243Z` while Tirion was mid-repair (`fix:…:flaky-cache-race:try1` started, not done). Exit 137 → `resume` 5 s later → Omega recovered from its last checkpoint, aborted and redid the half-written effect, and finished at 05:59:47Z with no effect done twice. See `ep-20261221T055243Z/events.jsonl` (`crash.detected`, `recovery.effect_aborted`, `run.resumed`) and its morning report.
- `events.jsonl` — watchdog events (`drill.kill`, `process.killed` with `"planned":true`).
- `ep-*/` — per epoch: Omega checkpoints, idempotent effects journal, workflow events, PR drafts, morning report.

Absolute paths were rewritten; git worktrees were left out. Reports: https://nightshift.vvtao.app
