"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { retry } from "@/lib/retry";
import { ApiError, markDoneSwiping } from "../session-api";

/** Two more tries after the first, a little further apart each time. */
const RETRY_DELAYS_MS = [1000, 2000];

/** Worth another try: the network dropped or the server failed. A 4xx would only fail the same way. */
function isTransient(error: unknown) {
  return !(error instanceof ApiError) || error.status >= 500;
}

type Outcome = "sent" | "failed" | "retrying";

type Args = {
  sessionId: string;
  /** The batch this screen is showing. */
  batch: number;
  /** The member's deck for this batch is loaded and they are through it. */
  finished: boolean;
  /** The members row already says this member is done with the batch. */
  serverDone: boolean;
  /** Every member's row says done. */
  everyoneDone: boolean;
  /** Called after the server took it, to refetch the members. */
  onSaved: () => void | Promise<void>;
};

/**
 * Tells the server this member finished the batch, once per batch.
 *
 * The call is safe to repeat (the server flips the flag once, ignores a
 * batch the session has moved on from, and tallies only when nobody is
 * left), so a failure is retried twice with a short wait. If that fails
 * too, `failed` turns on and the screen offers Try again: without it the
 * member would see themselves done while the group waits on them for good.
 *
 * It also repairs one stuck state. If the last member's flag landed but the
 * tally behind it failed, everyone is done and nothing is left to start the
 * tally. A member who opens the screen in that state sends the call once
 * more. Only on first load, so the phones already showing "Everyone's done"
 * don't all send it at the moment the last member finishes.
 */
export function useDoneSwiping({ sessionId, batch, finished, serverDone, everyoneDone, onSaved }: Args) {
  const [state, setState] = useState<{ batch: number; outcome: Outcome } | null>(null);
  const [stuckOnLoad] = useState(() => (serverDone && everyoneDone ? batch : null));
  const startedFor = useRef<number | null>(null);
  const batchRef = useRef(batch);
  const onSavedRef = useRef(onSaved);
  useEffect(() => {
    batchRef.current = batch;
    onSavedRef.current = onSaved;
  });

  const send = useCallback(
    async (forBatch: number) => {
      const settle = (outcome: Outcome) =>
        // A result for a batch the screen has left is nobody's news.
        setState((current) => (batchRef.current === forBatch ? { batch: forBatch, outcome } : current));
      try {
        await retry(() => markDoneSwiping(sessionId, forBatch), {
          delaysMs: RETRY_DELAYS_MS,
          shouldRetry: isTransient,
          cancelled: () => batchRef.current !== forBatch,
        });
        settle("sent");
        void onSavedRef.current();
      } catch (error) {
        console.warn("done-swiping failed", error);
        settle("failed");
      }
    },
    [sessionId],
  );

  const wanted = finished && (!serverDone || stuckOnLoad === batch);
  useEffect(() => {
    if (!wanted || startedFor.current === batch) return;
    startedFor.current = batch;
    void send(batch);
  }, [wanted, batch, send]);

  const outcome = state?.batch === batch ? state.outcome : null;
  return {
    /** The retries ran out. Stays on while a manual retry is in flight, so the message doesn't blink. */
    failed: outcome === "failed" || outcome === "retrying",
    retrying: outcome === "retrying",
    /** Try again, with the same two retries behind it. */
    retry: () => {
      setState({ batch, outcome: "retrying" });
      void send(batch);
    },
  };
}
