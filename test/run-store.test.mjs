import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { RunStore, EffectLedger } from '../src/lib/run-store.mjs';
import { tmpDir } from './_helpers.mjs';

test('writeAtomic replaces the file and leaves no .tmp behind', () => {
  const store = new RunStore(tmpDir('store'));
  store.writeAtomic('checkpoint.json', { superstep: 1 });
  store.writeAtomic('checkpoint.json', { superstep: 2 });
  assert.deepEqual(store.readJson('checkpoint.json'), { superstep: 2 });
  assert.equal(fs.existsSync(store.file('checkpoint.json.tmp')), false);
});

test('run artifacts reject external paths, symbolic links and hard links', () => {
  const dir = tmpDir('store-links');
  const store = new RunStore(path.join(dir, 'run'));
  const outside = path.join(dir, 'outside');
  fs.writeFileSync(outside, 'unchanged');
  assert.throws(() => store.readJson('../outside'), /inside the configured workspace/);
  fs.symlinkSync(outside, path.join(dir, 'run', 'checkpoint.json.tmp'));
  assert.throws(() => store.writeAtomic('checkpoint.json', {}), /Linked workspace paths/);
  fs.linkSync(outside, path.join(dir, 'run', 'events.jsonl'));
  assert.throws(() => store.append('events.jsonl', {}), /Linked workspace paths/);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'unchanged');
});

test('readJsonl ignores a torn last line from a killed writer', () => {
  const store = new RunStore(tmpDir('store'));
  store.append('effects.jsonl', { key: 'a', status: 'done' });
  fs.appendFileSync(store.file('effects.jsonl'), '{"key":"b","sta');
  assert.deepEqual(store.readJsonl('effects.jsonl').map((e) => e.key), ['a']);
});

test('EffectLedger runs an effect once and replays its result', async () => {
  const ledger = new EffectLedger(new RunStore(tmpDir('ledger')));
  let calls = 0;
  const fn = async () => { calls += 1; return { n: calls }; };
  assert.deepEqual(await ledger.once('fix:e:t:try1', fn), { n: 1 });
  assert.deepEqual(await ledger.once('fix:e:t:try1', fn), { n: 1 });
  assert.equal(calls, 1);
});

test('EffectLedger refuses to rerun an in-flight effect until it is aborted', async () => {
  const dir = tmpDir('ledger');
  const store = new RunStore(dir);
  store.append('effects.jsonl', { key: 'verify:e:abc', status: 'started', meta: { wtDir: '/x' } });
  const ledger = new EffectLedger(store);
  assert.deepEqual(ledger.inFlight().map((e) => e.key), ['verify:e:abc']);
  await assert.rejects(ledger.once('verify:e:abc', async () => 1), /still in flight/);
  ledger.abort('verify:e:abc', 'test');
  assert.equal(ledger.inFlight().length, 0);
  assert.equal(await ledger.once('verify:e:abc', async () => 7), 7);
  const lines = fs.readFileSync(path.join(dir, 'effects.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).status);
  assert.deepEqual(lines, ['started', 'aborted', 'started', 'done']);
});
