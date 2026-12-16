# target-fixture — the proving ground

A tiny shop backend that is **wrong on purpose**. NightShift Gatekeeper patrols it,
plans repairs, lets Tirion fix it in isolated worktrees and only delivers what passes
the SonarQube Quality Gate *and* a 100 % stable re-run of the test suite.

| File | Planted problem | Sonar rule / signal |
| --- | --- | --- |
| `src/checkout.js` | `eval` on discount codes | `javascript:S1523` (vulnerability) |
| `src/checkout.js` | hard-coded credential | `javascript:S2068` (hotspot) |
| `src/checkout.js` | shell command built by string concatenation | `javascript:S4721` (hotspot) |
| `src/checkout.js` | `Math.random()` for order tokens | `javascript:S2245` (hotspot) |
| `src/format.js` | `==`, unused variable, empty `catch` | `S1440`, `S1481`, `S108` (smells) |
| `src/shipping.js` | deeply nested rules | `javascript:S3776` (cognitive complexity) |
| `src/session.js` | reads the clock twice per session | flaky test, **deterministic** |
| `src/cache.js` | no in-flight de-duplication | flaky test, **race** |

## The two flaky tests

Both are switched on by environment variables so the flake is reproducible on demand.
`NS_RUN_INDEX` (set by the flaky detector for each re-run) picks the "unlucky" runs:

* `FIXTURE_FLAKY_CLOCK=1` — `test/session.test.js` uses a clock that ticks 1 ms per read on
  every 5th run (a slow CI box crossing a millisecond boundary). The double clock read in
  `createSession` then breaks `expiresAt - issuedAt === ttl`.
* `FIXTURE_FLAKY_RACE=1` — `test/cache.test.js` starts the second `getOrLoad` 1 ms after
  the first on 3 of every 10 runs, before the 5 ms loader resolves, so the loader runs twice.

With both on, 10 re-runs pass 6 times: **60 % stable**. After the repairs: **100 %**.

```bash
npm test                 # flakes off: always green
npm run test:flaky       # flakes on, NS_RUN_INDEX unset: random index per run
```
