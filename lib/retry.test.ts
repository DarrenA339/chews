import { describe, expect, it, vi } from "vitest";
import { retry } from "./retry";

const DELAYS = [1000, 2000];

function flaky(failures: number, error: unknown = new Error("down")) {
  let calls = 0;
  return vi.fn(async () => {
    calls += 1;
    if (calls <= failures) throw error;
    return `ok on try ${calls}`;
  });
}

describe("retry", () => {
  it("returns the first success without waiting", async () => {
    const sleep = vi.fn(async () => {});
    const fn = flaky(0);

    expect(await retry(fn, { delaysMs: DELAYS, sleep })).toBe("ok on try 1");
    expect(fn).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("tries again after each delay and returns the first success", async () => {
    const sleep = vi.fn(async () => {});
    const fn = flaky(2);

    expect(await retry(fn, { delaysMs: DELAYS, sleep })).toBe("ok on try 3");
    expect(fn).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls).toEqual([[1000], [2000]]);
  });

  it("throws the last error once the retries run out: two retries is three tries", async () => {
    const sleep = vi.fn(async () => {});
    const fn = flaky(5);

    await expect(retry(fn, { delaysMs: DELAYS, sleep })).rejects.toThrow("down");
    expect(fn).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("doesn't retry an error that isn't worth it", async () => {
    const sleep = vi.fn(async () => {});
    const refused = Object.assign(new Error("Sign in first."), { status: 401 });
    const fn = flaky(5, refused);
    const shouldRetry = (error: unknown) => (error as { status?: number }).status !== 401;

    await expect(retry(fn, { delaysMs: DELAYS, sleep, shouldRetry })).rejects.toBe(refused);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("stops when the caller cancels, before or during the wait", async () => {
    const before = flaky(5);
    await expect(retry(before, { delaysMs: DELAYS, sleep: async () => {}, cancelled: () => true })).rejects.toThrow("down");
    expect(before).toHaveBeenCalledTimes(1);

    let cancelled = false;
    const during = flaky(5);
    const sleep = vi.fn(async () => {
      cancelled = true;
    });
    await expect(retry(during, { delaysMs: DELAYS, sleep, cancelled: () => cancelled })).rejects.toThrow("down");
    expect(during).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it("waits with a real timer by default", async () => {
    vi.useFakeTimers();
    try {
      const fn = flaky(1);
      const result = retry(fn, { delaysMs: [1000] });
      await vi.advanceTimersByTimeAsync(999);
      expect(fn).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await result).toBe("ok on try 2");
    } finally {
      vi.useRealTimers();
    }
  });
});
