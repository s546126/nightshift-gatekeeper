import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionStore } from '../src/session.js';
import { runIndex } from './_run-index.js';

// Deterministic flaky test. With FIXTURE_FLAKY_CLOCK=1, every 5th run uses a clock that
// advances 1 ms on each read, like a loaded CI machine crossing a millisecond boundary.
function testClock() {
  let now = 1_700_000_000_000;
  const ticking = process.env.FIXTURE_FLAKY_CLOCK === '1' && runIndex() % 5 === 0;
  return () => (ticking ? now++ : now);
}

test('session: lifetime is exactly the ttl', () => {
  const store = createSessionStore({ clock: testClock(), ttlMs: 1_000 });
  const s = store.createSession('u1');
  assert.equal(s.expiresAt - s.issuedAt, 1_000);
});

test('session: expiry boundary', () => {
  const store = createSessionStore({ clock: () => 0, ttlMs: 10 });
  const s = store.createSession('u2');
  assert.equal(store.isExpired(s, 9), false);
  assert.equal(store.isExpired(s, 10), true);
});
