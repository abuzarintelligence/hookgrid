import os from 'os';
import { CONFIG } from '../config.js';

/**
 * Inspects current CPU cores, load average, and free memory to dynamically
 * calculate optimal parallelism for I/O-bound vs CPU/media-bound tasks.
 */
export function getResourceSnapshot() {
  const cpus = os.cpus()?.length || 2;
  const totalMemMB = Math.round(os.totalmem() / (1024 * 1024));
  const freeMemMB = Math.round(os.freemem() / (1024 * 1024));
  const load1m = os.loadavg()[0] || 0;
  const loadRatio = cpus > 0 ? load1m / cpus : 0;

  return {
    cpus,
    totalMemMB,
    freeMemMB,
    load1m: Number(load1m.toFixed(2)),
    loadRatio: Number(loadRatio.toFixed(2)),
  };
}

/**
 * Dynamically expands or throttles concurrency based on available system resources.
 * @param {'network'|'cpu'|'heavy_video'} taskType
 */
export function getDynamicConcurrency(taskType = 'network') {
  if (CONFIG.MAX_WORKERS_OVERRIDE && CONFIG.MAX_WORKERS_OVERRIDE > 0) {
    return CONFIG.MAX_WORKERS_OVERRIDE;
  }
  const snap = getResourceSnapshot();
  const headroomFactor = snap.loadRatio > 0.85 ? 0.5 : snap.loadRatio > 0.6 ? 0.75 : 1.0;

  if (taskType === 'heavy_video') {
    // Each video watcher worker uses ~600MB RAM + 1-2 CPU threads
    const byRam = Math.max(1, Math.floor(snap.freeMemMB / 900));
    const byCpu = Math.max(1, Math.floor(snap.cpus * headroomFactor));
    return Math.max(1, Math.min(byRam, byCpu, 6));
  }

  if (taskType === 'cpu') {
    return Math.max(1, Math.min(8, Math.floor(snap.cpus * headroomFactor)));
  }

  // Network / yt-dlp metadata & search parallelism scales higher than CPU cores
  const byMem = Math.max(2, Math.floor(snap.freeMemMB / 256));
  const byCpu = Math.max(2, Math.floor(snap.cpus * 3 * headroomFactor));
  return Math.max(2, Math.min(byMem, byCpu, 12));
}

/**
 * Runs an async mapper over items with dynamic concurrency limit.
 */
export async function parallelMap(items, mapper, taskType = 'network') {
  if (!Array.isArray(items) || items.length === 0) return [];
  const concurrency = Math.min(items.length, getDynamicConcurrency(taskType));
  const results = new Array(items.length);
  let nextIdx = 0;

  async function worker() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) break;
      try {
        results[idx] = { ok: true, value: await mapper(items[idx], idx) };
      } catch (err) {
        results[idx] = { ok: false, error: err?.message || String(err) };
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results;
}
