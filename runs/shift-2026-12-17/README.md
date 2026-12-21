# Unattended 6-hour night shift — 2026-12-17 (UTC)

Committed copy of the real run log (the live `runs/` folder is git-ignored so local runs stay local).

- `night-shift.log` — watchdog log: shift started 01:53:29Z, planned to run 21600 s, "shift over after 21600s" at 07:53:29Z. Nobody touched the machine in between.
- `events.jsonl` — watchdog events (epoch starts/finishes, the planned SIGKILL drill and resume).
- `ep-*/` — one folder per patrol epoch: Omega checkpoints (`checkpoint.json`, `checkpoints.jsonl`), idempotent effects journal (`effects.jsonl`), workflow events, PR drafts (`deliveries/`) and the morning report (`reports/`).

Absolute paths were rewritten to `./`; git worktrees were left out.
Browse the reports at https://nightshift.vvtao.app
