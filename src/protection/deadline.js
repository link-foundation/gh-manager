import { CliError, EXIT_CODES } from '../exit-codes.js';

// Keep the timer referenced even for transports that ignore AbortSignal and
// return a forever-pending promise. Cancel fetch and body consumption together.
export async function bounded(parent, ms, description, run) {
  const controller = new AbortController();
  const signal = parent
    ? AbortSignal.any([parent, controller.signal])
    : controller.signal;
  let cancel;
  const aborted = new Promise((_, reject) => {
    cancel = () =>
      reject(
        new CliError(
          parent?.aborted
            ? 'Protection operation cancelled.'
            : `Timed out during ${description}.`,
          parent?.aborted ? EXIT_CODES.ABORTED : EXIT_CODES.VERIFICATION_FAILED
        )
      );
    signal.addEventListener('abort', cancel, { once: true });
  });
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    if (signal.aborted) {
      cancel();
      return await aborted;
    }
    return await Promise.race([aborted, run(signal)]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
  }
}
