import { setTimeout as pause } from 'node:timers/promises';
import { URLSearchParams } from 'node:url';

export const transient = (error) =>
  Number.isInteger(error.status) &&
  error.status >= 500 &&
  error.status <= 599 &&
  !error.retryAfter &&
  String(error.remaining) !== '0';

/** Retry one read, never a sequence of already completed pages. */
export async function retryJobRead(
  read,
  { sleep, log, rest, signal, onRetry } = {}
) {
  for (let retry = 0; ; retry++) {
    signal?.throwIfAborted();
    try {
      return await read();
    } catch (error) {
      signal?.throwIfAborted();
      if (rest?.readRetries || !transient(error) || retry === 2) {
        throw error;
      }
      const wait = 250 * 2 ** retry;
      log?.debug(
        `Actions job read: HTTP ${error.status}; retry ${retry + 1}/2`
      );
      onRetry?.({ retry: retry + 1, wait, reason: `http-${error.status}` });
      signal?.throwIfAborted();
      await (sleep ? sleep(wait) : pause(wait, undefined, { signal }));
    }
  }
}

// One timer also bounds injected readers and sleeps that ignore cancellation.
export async function boundedDiscovery(options, fail, discover) {
  const { signal: caller, timeoutMs, deadline, now } = options;
  if (
    [timeoutMs, deadline].some(
      (value) =>
        value !== undefined && (!Number.isSafeInteger(value) || value < 0)
    )
  ) {
    throw new RangeError(
      'Supply non-negative integer milliseconds for timeoutMs and deadline.'
    );
  }
  const end = Math.min(deadline ?? Infinity, now() + (timeoutMs ?? Infinity));
  const controller = new AbortController();
  const { signal } = controller;
  const cancel = () => controller.abort(fail('job-discovery-cancelled'));
  const expire = () => controller.abort(fail('job-discovery-timeout'));
  const check = () => {
    if (now() >= end) {
      expire();
    }
    signal.throwIfAborted();
  };
  if (caller?.aborted) {
    cancel();
  }
  check();
  const remaining = end - now();
  if (Number.isFinite(remaining) && remaining > 2147483647) {
    throw new RangeError('Job discovery timeout exceeds the timer limit.');
  }
  const timer = Number.isFinite(remaining)
    ? setTimeout(expire, remaining)
    : undefined;
  caller?.addEventListener('abort', cancel, { once: true });

  const stopped = new Promise((_, reject) =>
    signal.addEventListener('abort', () => reject(signal.reason), {
      once: true,
    })
  );
  try {
    const result = await Promise.race([discover(signal, check), stopped]);
    check();
    return result;
  } catch (error) {
    check();
    throw error;
  } finally {
    clearTimeout(timer);
    caller?.removeEventListener('abort', cancel);
  }
}

export function jobReader(options, signal, check) {
  const { rest, onResponse, onProgress, log, sleep } = options;
  function report(event) {
    check();
    onProgress?.(event);
    check();
  }
  async function read(path, context) {
    report({ type: 'request', ...context });
    const onRetry = ({ retry, wait, reason }) =>
      report({ type: 'retry', ...context, retry, wait, reason });
    const body = await retryJobRead(
      () => {
        check();
        return rest.request(path, { signal, onResponse, onRetry });
      },
      { rest, sleep, log, signal, onRetry }
    );
    check();
    return body;
  }
  return { read, report };
}

export async function inventory(
  reader,
  path,
  source,
  query,
  fail,
  state = { ids: new Set() }
) {
  const items = [];
  const seen = state.ids;
  for (let page = 1; ; page++) {
    const params = new URLSearchParams({
      ...query,
      per_page: '100',
      page: String(page),
    });
    const body = await reader.read(`${path}?${params}`, {
      source,
      page,
      count: items.length,
    });
    const batch = body?.[source];
    const total = pageTotal(body, batch, source, page, state, fail);
    state.total = total;
    for (const item of batch) {
      if (
        !Number.isSafeInteger(item?.id) ||
        item.id <= 0 ||
        seen.has(item.id)
      ) {
        throw fail();
      }
      seen.add(item.id);
      items.push(item);
    }
    if (items.length > total || (batch.length < 100 && items.length < total)) {
      throw fail();
    }
    reader.report({ type: 'page', source, page, count: items.length, total });
    if (batch.length < 100 || items.length === total) {
      return items;
    }
  }
}

function pageTotal(body, batch, source, page, state, fail) {
  const total = body?.total_count;
  if (
    !Array.isArray(batch) ||
    batch.length > 100 ||
    (total !== undefined && (!Number.isSafeInteger(total) || total < 0)) ||
    (source === 'check_runs' && total === undefined) ||
    (page > 1 && state.total !== total)
  ) {
    throw fail();
  }
  return total;
}
