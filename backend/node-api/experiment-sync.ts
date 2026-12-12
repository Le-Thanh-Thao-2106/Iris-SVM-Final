import { rpc } from './identity.ts';

const reportsEndpoint = process.env.DA1_REPORTS_API_URL || '';
const secret = process.env.DA1_IDENTITY_SECRET || '';
let pending: NodeJS.Timeout | undefined;
let running = false;
let requested = false;

export function scheduleExperimentSync() {
  if (!reportsEndpoint || secret.length < 32) return;
  requested = true;
  if (pending || running) return;
  pending = setTimeout(() => {
    pending = undefined;
    void syncExperiments();
  }, 3000);
  pending.unref();
}

async function syncExperiments() {
  running = true;
  requested = false;
  try {
    const snapshot = await rpc('iris_experiment_snapshot', {});
    const response = await fetch(new URL('/account/portal/da1/experiments/snapshot', reportsEndpoint), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-DA1-Client': secret },
      body: JSON.stringify(snapshot),
      signal: AbortSignal.timeout(30000),
      redirect: 'error',
    });
    if (!response.ok) console.error('Iris experiment sync failed:', response.status);
  } catch (error) {
    console.error('Iris experiment sync failed:', error instanceof Error ? error.name : 'unknown');
  } finally {
    running = false;
    if (requested) scheduleExperimentSync();
  }
}

export function startExperimentSync() {
  if (!reportsEndpoint || secret.length < 32) return;
  scheduleExperimentSync();
  setInterval(scheduleExperimentSync, 5 * 60 * 1000).unref();
}
