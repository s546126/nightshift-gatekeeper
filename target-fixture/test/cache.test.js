import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createCache } from '../src/cache.js';
import { runIndex } from './_run-index.js';

// Race flaky test. With FIXTURE_FLAKY_RACE=1, 3 of every 10 runs start the second caller
// while the first loader is still in flight; the other runs wait for the first load to settle.
function isRaceRun() {
  return process.env.FIXTURE_FLAKY_RACE === '1' && (runIndex() * 7) % 10 < 3;
}

test('cache: concurrent callers share one load', async () => {
  const cache = createCache();
  let loads = 0;
  const race = isRaceRun();
  const loader = async (key) => {
    loads += 1;
    await sleep(race ? 40 : 5);
    return `value:${key}`;
  };
  const first = cache.getOrLoad('sku-1', loader);
  if (race) {
    await Promise.resolve();
  } else {
    await first;
  }
  const second = cache.getOrLoad('sku-1', loader);
  assert.deepEqual(await Promise.all([first, second]), ['value:sku-1', 'value:sku-1']);
  assert.equal(loads, 1);
});
