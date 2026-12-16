#!/usr/bin/env node
// Offline stand-in for `tirion --prompt -`, used ONLY by drills and tests when no model
// provider is configured. It applies canned edits to the planted problems in
// target-fixture, including a deliberately incomplete first try for two tickets so the
// gate's send-back path is exercised. Every report built from a mock run says so.
import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const ticket = process.env.NS_TICKET;
const tryN = Number(process.env.NS_TRY || '1');
const delay = Number(process.env.NS_MOCK_FIXER_DELAY_MS || '0');

let prompt = '';
if (process.argv.includes('-')) {
  try { prompt = fs.readFileSync(0, 'utf8'); } catch { prompt = ''; }
}

function edit(file, pairs) {
  let text = fs.readFileSync(file, 'utf8');
  for (const [from, to] of pairs) {
    if (text.includes(from)) text = text.replace(from, to);
    else if (!text.includes(to)) throw new Error(`mock-tirion: pattern not found in ${file}`);
    // else: already applied by an earlier try on this branch
  }
  fs.writeFileSync(file, text);
}

const PLANS = {
  'sec-checkout': (n) => {
    const pairs = [
      ["import { execSync } from 'node:child_process';", "import { execFileSync } from 'node:child_process';\nimport { randomBytes } from 'node:crypto';"],
      ["const DISCOUNTS = { TEN: '-10', HALF: '*0.5', VIP: '*0.8' };", 'const DISCOUNTS = {\n  TEN: (total) => total - 10,\n  HALF: (total) => total * 0.5,\n  VIP: (total) => total * 0.8,\n};'],
      ['  return eval(total + DISCOUNTS[code]);', '  return DISCOUNTS[code](total);'],
      ["  return execSync('tar czf /tmp/order-' + orderId + '.tgz orders/' + orderId, { stdio: 'ignore' });", "  const id = String(orderId).replace(/[^\\w-]/g, '');\n  return execFileSync('tar', ['czf', `/tmp/order-${id}.tgz`, `orders/${id}`], { stdio: 'ignore' });"],
      ['  return Math.random().toString(36).slice(2, 12);', "  return randomBytes(8).toString('hex');"],
    ];
    if (n >= 2) {
      pairs.push(["const API_PASSWORD = 'nightshift-fixture-pass';", 'const API_PASSWORD = process.env.CHECKOUT_API_PASSWORD ?? \'\';']);
    }
    return { file: 'src/checkout.js', pairs, note: n >= 2 ? 'moved the credential to CHECKOUT_API_PASSWORD' : 'removed eval, shell concatenation and Math.random (credential left in place)' };
  },
  'flaky-session-clock': () => ({
    file: 'src/session.js',
    pairs: [['      seq += 1;\n', '      seq += 1;\n      const issuedAt = clock();\n'], ['        issuedAt: clock(),\n        expiresAt: clock() + ttlMs,', '        issuedAt,\n        expiresAt: issuedAt + ttlMs,']],
    note: 'read the clock once per session',
  }),
  'flaky-cache-race': (n) => (n >= 2
    ? {
      file: 'src/cache.js',
      pairs: [['  const values = new Map();\n', '  const values = new Map();\n  const inFlight = new Map();\n'], ['      const value = await loader(key);\n      values.set(key, value);\n      return value;', '      if (!inFlight.has(key)) {\n        inFlight.set(key, Promise.resolve(loader(key)).then((value) => {\n          values.set(key, value);\n          return value;\n        }).finally(() => inFlight.delete(key)));\n      }\n      return inFlight.get(key);']],
      note: 'share the in-flight promise per key',
    }
    : {
      file: 'src/cache.js',
      pairs: [['      const value = await loader(key);', '      await Promise.resolve();\n      const value = await loader(key);']],
      note: 'yield once before loading (does not remove the race)',
    }),
  'smell-format': () => ({
    file: 'src/format.js',
    pairs: [['  let unusedPadding = 2;\n', ''], ["currency == 'JPY'", "currency === 'JPY'"], ['  try {\n    const n = Number.parseInt(raw, 10);\n    if (Number.isNaN(n) || n < 0) {\n      return 0;\n    }\n    return n;\n  } catch (err) {}\n  return 0;', '  const n = Number.parseInt(raw, 10);\n  if (Number.isNaN(n) || n < 0) {\n    return 0;\n  }\n  return n;']],
    note: 'strict equality, dropped dead variable and empty catch',
  }),
};

// Notice a SIGKILLed supervisor: stop instead of editing a worktree recovery may be resetting.
const parent = process.ppid;
const watchdog = setInterval(() => { if (process.ppid !== parent) process.exit(130); }, 50);

console.log(`mock-tirion: ticket=${ticket} try=${tryN} prompt=${prompt.length} chars`);
if (ticket === 'complexity-shipping') {
  console.log('NEEDS_HUMAN: reducing shippingCost complexity means re-deciding surcharge precedence (coupon vs express vs hazmat); a pricing owner must confirm the rules first.');
  clearInterval(watchdog);
  process.exit(0);
}
const plan = PLANS[ticket]?.(tryN);
if (!plan) {
  console.log(`NEEDS_HUMAN: no repair recipe for ${ticket}`);
  clearInterval(watchdog);
  process.exit(0);
}
if (delay > 0) {
  // Leave a dirty, half-written file behind first: a kill now must be cleaned up by recovery.
  fs.appendFileSync(plan.file, '\n// mock-tirion: work in progress\n');
  await sleep(delay);
  const text = fs.readFileSync(plan.file, 'utf8').replace('\n// mock-tirion: work in progress\n', '');
  fs.writeFileSync(plan.file, text);
}
edit(plan.file, plan.pairs);
console.log(`mock-tirion: edited ${plan.file}: ${plan.note}`);
clearInterval(watchdog);
