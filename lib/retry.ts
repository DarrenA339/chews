export type RetryOptions = {
  /** How long to wait before each retry, one entry per retry: `[1000, 2000]` tries up to three times. */
  delaysMs: readonly number[];
  /** Whether a failure is worth another try. Every failure is, unless this says otherwise. */
  shouldRetry?: (error: unknown) => boolean;
  /** The caller no longer wants the result: stop retrying and throw the last error. */
  cancelled?: () => boolean;
  /** The wait between tries (tests pass their own). */
  sleep?: (ms: number) => Promise<void>;
};

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Runs `fn`, and on failure waits and runs it again, once per entry in
 * `delaysMs`. Resolves with the first success; throws the last error when
 * the tries run out, the error is not worth retrying, or the caller
 * cancelled. Only for calls that are safe to repeat.
 */
export async function retry<T>(fn: () => Promise<T>, options: RetryOptions): Promise<T> {
  const { delaysMs, shouldRetry = () => true, cancelled = () => false, sleep = wait } = options;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= delaysMs.length || !shouldRetry(error) || cancelled()) throw error;
      await sleep(delaysMs[attempt]);
      if (cancelled()) throw error;
    }
  }
}
