// Watch only the watchdog's current child. An elapsed deadline is permission to
// look for a kill point, not permission to interrupt startup or an idle patrol.
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { EffectLedger, RunStore } from '../src/lib/run-store.mjs';

const [runDir, child, fire, poll] = process.argv.slice(2);
const pid = Number(child);
const pollMs = Number(poll);
if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isFinite(pollMs) || pollMs < 1 || pollMs > 1000) {
  throw new Error('Expected a child PID and NS_DRILL_POLL_MS between 1 and 1000');
}

function signalChild(signal) {
  try {
    process.kill(pid, signal);
    return true;
  } catch (err) {
    if (err.code === 'ESRCH') return false;
    throw err;
  }
}

function repairInFlight() {
  if (!['run-config.json', 'checkpoint.json'].every((name) => fs.existsSync(path.join(runDir, name)))) return false;
  const ledger = new EffectLedger(new RunStore(runDir));
  return ledger.inFlight().some(({ key, pid: owner }) => owner === pid && key.startsWith('fix:'));
}

async function drill() {
  while (signalChild(0)) {
    if (Date.now() >= Number(fire) * 1000 && repairInFlight()) return signalChild('SIGKILL');
    await sleep(pollMs);
  }
  return false;
}

process.exitCode = await drill() ? 0 : 1;
