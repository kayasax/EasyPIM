import { randomUUID } from 'node:crypto';

const WAIT_MS = Number(process.env.EASYPIM_MCP_WAIT_MS ?? 40000);
const jobs = new Map();

const view = (j) => ({ jobId: j.id, tool: j.name, elapsedSeconds: Math.round((Date.now() - j.started) / 1000) });
const sleepUntil = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r('timeout'), ms))]);

// Runs fn; if it takes longer than waitMs the call returns a job handle and the work continues in the background.
export async function runOrDetach(name, fn, { waitMs = WAIT_MS, running }) {
  const j = { id: randomUUID().slice(0, 8), name, started: Date.now(), done: false };
  j.promise = Promise.resolve().then(fn).then((r) => { j.result = r; }, (e) => { j.result = { isError: true, content: [{ type: 'text', text: String(e.message ?? e) }] }; }).finally(() => { j.done = true; });
  jobs.set(j.id, j);
  if (await sleepUntil(j.promise, waitMs) !== 'timeout') { jobs.delete(j.id); return j.result; }
  return running(view(j));
}

// Returns the finished result (and forgets the job), or a "still running" handle after waitMs.
export async function jobStatus(id, { waitMs = WAIT_MS, running, unknown }) {
  const j = jobs.get(id);
  if (!j) return unknown(id, [...jobs.keys()]);
  if (!j.done && await sleepUntil(j.promise, waitMs) === 'timeout') return running(view(j));
  jobs.delete(id);
  return j.result;
}

export const pendingJobs = () => [...jobs.values()].map(view);
