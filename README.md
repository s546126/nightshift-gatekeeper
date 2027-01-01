# NightShift Gatekeeper

**An autonomous, crash-safe night crew for tech debt and flaky tests.**
It patrols a repository overnight, lets **Tirion** repair findings from **SonarQube Cloud** and flaky
tests in isolated git worktrees, and ships nothing unless the **Quality Gate is OK and the re-run
suite is 100 % stable**. The whole shift runs as a **Future AGI Omega** workflow that survives
`kill -9` and picks up where it died. In the morning you get a one-page report you can read in a
minute, or listen to.

> Built for the Night Shift hackathon (WeMakeDevs × Sonar Tirion × Future AGI Omega).
> "Write it with Tirion, run it on Omega, gate it with Sonar."

```
            ┌──────────────── Omega AgentWorkflowRunner (checkpoint every superstep) ────────────────┐
 input ──▶  patrol_triage ─▶ plan_remediation ─▶ tirion_fix ─▶ sonar_qg_verify ─▶ deliver_or_escalate ─▶ morning_report
            Sonar issues +    ordered tickets     tirion --prompt   N× re-runs +      green: branch/PR draft   HTML + spoken
            N× flaky re-runs                      in a worktree,    Quality Gate      red: quarantine +        briefing
                                                  LocalSandbox      ▲         │       postmortem
                                                  inheritEnv:false  └─ red ───┘  (Omega loop edge, max tries)
```

## What makes it safe to leave alone

| Concern | Mechanism |
| --- | --- |
| Power cut / OOM kill / `kill -9` | Every `workflow.checkpointed` event is written atomically (`checkpoint.json.tmp` → fsync → `renameSync`) and journaled in `checkpoints.jsonl`. `resume` hands the last checkpoint to `AgentWorkflowRunner.resume()`; finished supersteps are never scheduled again. |
| Duplicate side effects | Every effect inside a superstep goes through an idempotency key in `effects.jsonl`: `triage:<epoch>`, `plan:<epoch>`, `fix:<epoch>:<ticket>:try<n>`, `verify:<epoch>:<commitSha>`, `deliver:<epoch>:<ticket>`, `report:<epoch>`. Finished keys replay their result. |
| Half-written repairs | A key that was `started` but never `done` is an effect the kill interrupted. Recovery kills the orphaned fixer (found by a per-effect marker), `git reset --hard` + `git clean` its worktree to the sha the try started from, prunes stale worktrees, marks the key `aborted`, then the effect runs again. |
| Bad fixes | Hard gate (`src/tools/gatekeeper-git.mjs`): delivery throws unless `qualityGate === 'OK'`, `flakyFailures === 0` and the suite is green. A red try is sent back to `tirion_fix` with the gate's reasons; after `NS_FIX_MAX_TRIES` it is quarantined on `nightshift-quarantine/<epoch>/<ticket>` with a postmortem. |
| Secret leakage into the agent | Tirion runs as an Omega subagent (`SubagentSupervisor` + `CommandSubagentRunner`) inside `LocalSandbox({ mode: "local", root: <worktree>, inheritEnv: false })`. The child sees `PATH`, `HOME`, temp dirs and the names in `NS_TIRION_ENV_ALLOW`, nothing else. Hard timeout per try. |
| A morning report that flatters | The report is built only from the journals. Kills, resumes, timeouts, gate send-backs and escalations are listed to the second. Drill runs (mock fixer or offline gate) carry a banner saying exactly that. |

## Quick start

```bash
npm ci                                   # Node >= 22.18.0 (uses node:sqlite via Omega)
npm test                                 # unit + end-to-end tests, about a minute
npm run drill                            # real kill -9 mid-repair, then resume and check every step
```

Offline drill of a full night on the planted fixture (no tokens needed, clearly labelled as a drill):

```bash
node src/cli.mjs start --run-dir .drill-tmp/demo/run --fixer mock --sonar offline \
  --target "$(node -e "import('./src/lib/drill-target.mjs').then(m=>console.log(m.makeDrillTarget('.drill-tmp/demo')))")"
open .drill-tmp/demo/run/reports/morning-report.html    # Linux: xdg-open
```

The drill target must be new each time: `rm -rf .drill-tmp/demo` before you run it again.

Linux and macOS are supported. Git, bash and (for the long shift) tmux must be installed.

The real thing (Tirion + SonarQube Cloud), six hours in tmux. Use your own organization and project:

```bash
export SONAR_TOKEN=...  SONAR_ORGANIZATION=your-org  SONAR_PROJECT_KEY=your-org_your-project
tmux new -d -s nightshift 'NS_DRILL_KILL_AT_SEC=10800 scripts/run-night-shift.sh'
# runs/night-shift.log  (ISO-8601 UTC per line), runs/events.jsonl, runs/<epoch>/reports/
```

`scripts/run-night-shift.sh` keeps the crew on shift for `NS_SHIFT_SECONDS` (default 21600): it starts an
epoch, catches exit `137`, waits 5 s and resumes from the checkpoint, and starts a new patrol every
`NS_PATROL_INTERVAL` seconds. `NS_DRILL_KILL_AT_SEC=10800` arms one planned `kill -9` at hour 3.
Even if the timer elapses between patrols, the drill waits for a saved run config, an Omega
checkpoint, and an in-flight `tirion_fix` effect owned by the current process. If there is no
repair to interrupt, the drill stays armed. `resume` logs missing recovery files, preserves any
partial run in a sibling `.incomplete-*` directory, and starts again at the original path.

For a sub-minute watchdog smoke test, run against a disposable copy of the fixture:

```bash
smoke=$(mktemp -d)
NS_TARGET=$(node --input-type=module - "$smoke" <<'EOF'
import { makeDrillTarget } from './src/lib/drill-target.mjs';
console.log(makeDrillTarget(process.argv[2]));
EOF
)
NS_WORKSPACE_ROOT="$smoke" NS_TARGET="$NS_TARGET" NS_LOG_DIR="$smoke/runs" NS_FIXER=mock NS_SONAR_MODE=offline \
  NS_SHIFT_SECONDS=20 NS_RESTART_DELAY=0 NS_DRILL_KILL_AT_SEC=0 NS_DRILL_POLL_MS=25 \
  NS_MOCK_FIXER_DELAY_MS=600 NS_FLAKY_RUNS=5 npm run shift
```

The smoke log should show one planned kill, exit `137`, and a successful resume. The shift
deadline stops new patrols; it does not interrupt a running epoch.

## CLI

```
node src/cli.mjs start         --run-dir DIR [--target DIR] [--fixer tirion|mock] [--sonar live|offline]
node src/cli.mjs resume        --run-dir DIR
node src/cli.mjs report        --run-dir DIR [--out DIR]
node src/cli.mjs drill-sigkill [DRILL_DIR]
```

`--run-dir`, `--target` (including saved targets), and `--out` must be within the checkout by
default. Set `NS_WORKSPACE_ROOT` in the operator's environment to an existing, dedicated directory
for external targets and runs. Use a workspace that untrusted local users cannot write to: these
checks reject links and out-of-root paths, but are not an OS sandbox for the fixer or target tests.
Custom drill destinations must not already exist. The optional PR command requires system `gh`
at `/usr/bin/gh`.

## The proving ground: `target-fixture/`

A tiny shop backend with planted findings: a synthetic credential (not a real secret), `==`,
an unused variable, an empty `catch`, a cognitive
complexity of 46, and **two flaky tests** switched on by environment variables:

* `FIXTURE_FLAKY_CLOCK=1`: deterministic. A clock that ticks per read breaks a double clock read.
* `FIXTURE_FLAKY_RACE=1`: race. Two concurrent cache loads without in-flight de-duplication.

The flaky detector passes `NS_RUN_INDEX` to each re-run, so 10 re-runs are **60 % stable**, failing on
exactly runs 0, 3, 5 and 6, every time. See [`target-fixture/README.md`](target-fixture/README.md).

## Omega API notes (checked against the installed package)

Package: [`@future-agi/omega-core`](https://www.npmjs.com/package/@future-agi/omega-core) **1.4.2**
(`@omega/core` on npm is an unrelated package). Where the pre-hackathon blueprint differed from the real API:

* `defineWorkflow({ steps, edges })` returns `{ workflow, agents, tools }`; the runner takes `.workflow`.
  Tool nodes resolve through `new OmegaRuntime({ tools: ToolRegistry })`.
* Resume is `runner.resume(workflow, input, { checkpoint, runId })`; checkpoints arrive on
  `onEvent` as `workflow.checkpointed` (`event.checkpoint`) once per superstep.
* The fix ⇄ verify retry is a native `workflowLoopEdge('sonar_qg_verify', 'tirion_fix', { until: { path: 'output.content.allSettled', equals: true }, maxPasses })`.
* Omega's own tool journal is turned off (`journal: false`): side effects are journaled by `EffectLedger`
  with the blueprint's explicit idempotency keys instead of run-lineage keys.
* `LocalSandbox` has no per-command allow-list of host variables other than `secretEnv` (names only);
  that is how `NS_TIRION_ENV_ALLOW` is passed. `CommandSubagentRunner` does not put the task on argv,
  so the prompt goes over stdin (`tirion --prompt -`).

## Tirion

Tirion 0.5.0 runs headless as `tirion --prompt - --mode build --access workspace --no-subagents -C <worktree> --session-id nightshift-<epoch>-<ticket>-try<n>`.
It needs a model provider (`tirion auth set <provider>` or `tirion auth login`) and Vortex for
SonarQube-aware repairs (`tirion vortex setup --cloud … < token.txt`). Until those are configured, the
drill uses `scripts/mock-tirion.mjs`, an offline stand-in with canned edits for the fixture, and every
report it produces says so.

## Repository layout

```
src/workflow.mjs                 Omega graph, checkpoints, recovery, the six supersteps
src/tools/sonar-client.mjs       SonarQube Cloud API (issues, hotspots, CE task, gate) + offline rule engine
src/tools/flaky-detector.mjs     N× re-runs, per-test pass/fail, stability
src/tools/tirion-worker.mjs      tirion --prompt under SubagentSupervisor + LocalSandbox(inheritEnv:false)
src/tools/gatekeeper-git.mjs     worktrees, branches, quarantine, the hard delivery gate
src/report/                      morning-report.html (zero external resources) + spoken briefing
src/cli.mjs                      start | resume | report | drill-sigkill
scripts/verify-sigkill-resume.mjs  real kill -9 → resume → assertions
scripts/run-night-shift.sh       6 h tmux watchdog
target-fixture/                  the deliberately broken proving ground
```

## License

MIT

Tools used: Tirion implemented the watchdog and crash-recovery changes, addressed Sonar findings, added tests, and handled overnight repairs. Claude assisted with the initial implementation and run documentation. Codex assisted with demo capture.
