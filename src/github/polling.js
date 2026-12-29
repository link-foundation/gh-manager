import { rateDelay } from './read-policy.js';
import { delay } from '../verification.js';

// Keep observers isolated by authenticated client. Only concurrent GETs share
// a promise, so a later pre-write freshness check always goes to GitHub.
const pending = new WeakMap();
export function observe(rest, path, onResponse) {
  if (!pending.has(rest)) {
    pending.set(rest, new Map());
  }
  const reads = pending.get(rest);
  if (!reads.has(path)) {
    const read = { listeners: new Set() };
    read.result = Promise.resolve()
      .then(() =>
        rest.request(path, {
          onResponse(details) {
            read.details = details;
            for (const notify of read.listeners) {
              notify(details);
            }
          },
        })
      )
      .finally(() => reads.delete(path));
    reads.set(path, read);
  }
  const read = reads.get(path);
  if (onResponse) {
    read.listeners.add(onResponse);
    if (read.details) {
      onResponse(read.details);
    }
  }
  return read.result;
}

function state(value) {
  const run = value?.run ?? value;
  return JSON.stringify([
    run?.id,
    run?.run_attempt,
    run?.status,
    run?.conclusion,
    run?.updated_at,
    value?.acquisition,
    value?.jobs?.map((job) => [
      job.id,
      job.status,
      job.runner_id,
      job.conclusion,
    ]),
  ]);
}

function rateLimit(error) {
  return (
    error.status === 429 ||
    (error.status === 503 && error.retryAfter) ||
    (error.status === 403 &&
      (error.retryAfter || String(error.remaining) === '0'))
  );
}

/** Poll an Actions resource within one deadline, including GitHub's pauses. */
export async function pollActions({
  read,
  accept,
  interval,
  timeout,
  now = Date.now,
  sleep = delay,
  deadline = now() + timeout,
  log,
}) {
  let nextRead = 0;
  const headers = (details) => {
    const time = now();
    const { remaining, reset } = details;
    const pace =
      remaining > 0 && remaining <= 10 && reset
        ? Math.ceil((Number(reset) * 1000 - time) / remaining)
        : 0;
    nextRead = Math.max(
      nextRead,
      time + rateDelay(details, time),
      time + (pace || 0)
    );
  };
  const limited = () => nextRead > now();
  let previous;
  let value;
  let wait = interval;
  let unchanged = 0;
  for (;;) {
    try {
      value = await read(headers, limited);
      if (accept(value) && !limited()) {
        return { value, accepted: true };
      }
      const current = state(value);
      unchanged = current === previous ? unchanged + 1 : 0;
      previous = current;
    } catch (error) {
      if (!rateLimit(error)) {
        throw error;
      }
      headers(error);
    }
    const time = now();
    if (time >= deadline || nextRead > deadline) {
      return { value, accepted: false, unchanged, limited: limited() };
    }
    wait = unchanged ? Math.min(Math.max(interval, 60000), wait * 2) : interval;
    const ms = Math.min(deadline - time, Math.max(wait, nextRead - time));
    log?.debug(`Actions poll: unchanged=${unchanged}, next read in ${ms} ms`);
    await sleep(ms);
  }
}
