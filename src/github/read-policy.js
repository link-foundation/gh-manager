import { setTimeout as sleep } from 'node:timers/promises';

export class GitHubApiError extends Error {
  constructor(message, { status, path, code, retryAfter, remaining, reset }) {
    super(message);
    this.name = 'GitHubApiError';
    Object.assign(this, { status, path, code, retryAfter, remaining, reset });
  }
}

const transientCodes = new Set([
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'ECONNRESET',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'EPIPE',
]);

export function responseDetails(response) {
  const get = (key) => response.headers?.get?.(key);
  return {
    status: response.status,
    retryAfter: get('retry-after'),
    remaining: get('x-ratelimit-remaining'),
    reset: get('x-ratelimit-reset'),
  };
}

export function rateDelay({ retryAfter, remaining, reset, status }, now) {
  const delay = Number.isFinite(Number(retryAfter))
    ? Number(retryAfter) * 1000
    : Date.parse(retryAfter) - now;
  const exhausted = String(remaining) === '0';
  const untilReset =
    exhausted && Number(reset) ? Number(reset) * 1000 - now : 0;
  return (
    Math.max(0, delay || 0, untilReset) ||
    (status === 429 || exhausted ? 60000 : 0)
  );
}

function safeFailure(error, path) {
  if (error instanceof GitHubApiError) {
    return error;
  }
  const cause = error?.cause?.code ?? error?.code;
  const code = transientCodes.has(cause) ? cause : 'TRANSPORT_ERROR';
  return new GitHubApiError(`GitHub request failed (${code}).`, {
    status: 0,
    path,
    code,
  });
}

function retryable({ status, code }) {
  return (
    transientCodes.has(code) ||
    code === 'INVALID_JSON' ||
    status === 408 ||
    status === 429 ||
    (status >= 500 && status <= 599)
  );
}

// A single budget covers fetch, response consumption and decoding. Never retry
// before GitHub allows it, or turn a long rate-limit pause into an unbounded wait.
export function readPolicy(retries) {
  if (!Number.isSafeInteger(retries) || retries < 0 || retries > 3) {
    throw new RangeError('readRetries must be an integer from 0 to 3.');
  }
  return async (path, { method = 'GET', signal, onRetry }, operation) => {
    const limit = /^(GET|HEAD)$/i.test(method) ? retries : 0;
    for (let index = 0; ; index++) {
      signal?.throwIfAborted();
      let result;
      let failure;
      try {
        result = await operation();
      } catch (error) {
        if (error?.name === 'AbortError') {
          throw error;
        }
        failure = safeFailure(error, path);
      }
      signal?.throwIfAborted();
      const outcome = failure ?? result;
      const wait = Math.max(250 * 2 ** index, rateDelay(outcome, Date.now()));
      if (index >= limit || !retryable(outcome) || wait > 5000) {
        if (failure) {
          throw failure;
        }
        return result;
      }
      onRetry?.({
        retry: index + 1,
        wait,
        reason: retryReason(outcome),
      });
      await sleep(wait, undefined, { signal });
    }
  };
}

function retryReason(outcome) {
  return outcome.code || !Number.isInteger(outcome.status)
    ? 'read-error'
    : `http-${outcome.status}`;
}
