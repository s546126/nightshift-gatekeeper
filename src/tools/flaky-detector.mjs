// Re-run a test suite N times and separate flaky tests (sometimes fail) from broken ones
// (always fail). Each run gets NS_RUN_INDEX so a reproducible flake stays reproducible,
// and the child starts from an explicit environment, never the host's.
import { spawn } from 'node:child_process';

const TAP_RESULT = /^\s*(not ok|ok)\s+\d+\s+-\s+(.+?)(\s+#\s*(SKIP|TODO).*)?$/;

/** Parse node:test TAP output into { name: passed } for leaf and top-level tests. */
export function parseTap(text) {
  const results = {};
  for (const line of text.split('\n')) {
    const m = TAP_RESULT.exec(line);
    if (!m || m[4]) continue;
    const name = m[2].trim();
    if (/^(file|test)$/.test(name) || /\.test\.m?js$/.test(name)) continue;
    // a test that ever fails within one run counts as failed for that run
    results[name] = (results[name] ?? true) && m[1] === 'ok';
  }
  return results;
}

function runOnce({ cwd, command, env, timeoutMs }) {
  return new Promise((resolve) => {
    const child = spawn(command[0], command.slice(1), { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, out, err });
    });
  });
}

export function percent(x) {
  return `${Math.round(x * 100)}%`;
}

/**
 * @returns {Promise<{runs:number, passedRuns:number, stability:number, perTest:Record<string,{pass:number,fail:number}>, flakyTests:string[], brokenTests:string[], failingRunIndexes:number[]}>}
 */
export async function detectFlaky({ cwd, runs = 10, command = ['node', '--test', '--test-reporter=tap', 'test/*.test.js'], env = {}, timeoutMs = 120_000, basePath = process.env.PATH } = {}) {
  const cmd = command.includes('--test-reporter=tap') || command[0] !== 'node'
    ? command
    : [command[0], command[1], '--test-reporter=tap', ...command.slice(2)];
  const perTest = {};
  const failingRunIndexes = [];
  let passedRuns = 0;
  for (let i = 0; i < runs; i += 1) {
    const childEnv = { PATH: basePath, HOME: process.env.HOME, NO_COLOR: '1', ...env, NS_RUN_INDEX: String(i) };
    const res = await runOnce({ cwd, command: cmd, env: childEnv, timeoutMs });
    const results = parseTap(res.out);
    const ok = res.code === 0 && Object.values(results).every(Boolean);
    if (ok) passedRuns += 1;
    else failingRunIndexes.push(i);
    for (const [name, passed] of Object.entries(results)) {
      perTest[name] ??= { pass: 0, fail: 0 };
      perTest[name][passed ? 'pass' : 'fail'] += 1;
    }
    if (Object.keys(results).length === 0 && !ok) {
      perTest['<suite did not run>'] ??= { pass: 0, fail: 0 };
      perTest['<suite did not run>'].fail += 1;
    }
  }
  const flakyTests = Object.entries(perTest).filter(([, s]) => s.fail > 0 && s.pass > 0).map(([n]) => n).sort();
  const brokenTests = Object.entries(perTest).filter(([, s]) => s.fail > 0 && s.pass === 0).map(([n]) => n).sort();
  return { runs, passedRuns, stability: runs ? passedRuns / runs : 0, perTest, flakyTests, brokenTests, failingRunIndexes };
}
