import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createCache } from '../src/cache.js';
import { runIndex } from './_run-index.js';

// Race flaky test. With FIXTURE_FLAKY_RACE=1, 3 of every 10 runs start the second caller
// 1 ms after the first, while the 5 ms loader is still in flight.
function stagger() {
  if (process.env.FIXTURE_FLAKY_RACE !== '1') return 25;
  return (runIndex() * 7) % 10 < 3 ? 1 : 25;
}

test('cache: concurrent callers share one load', async () => {
  const cache = createCache();
  let loads = 0;
  const loader = async (key) => {
    loads += 1;
    await sleep(5);
    return `value:${key}`;
  };
  const first = cache.getOrLoad('sku-1', loader);
  await sleep(stagger());
  const second = cache.getOrLoad('sku-1', loader);
  assert.deepEqual(await Promise.all([first, second]), ['value:sku-1', 'value:sku-1']);
  assert.equal(loads, 1);
});
