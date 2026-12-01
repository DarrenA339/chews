"use client";

import { useState } from "react";
import { AlertIcon, ArrowRightIcon, CheckIcon, LockIcon } from "@/components/icons";
import { FlowScreen } from "@/components/layout/flow-screen";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { toPersonColor } from "@/lib/people";
import type { MemberView, SessionView } from "../session-types";

type DoneViewProps = {
  session: SessionView;
  members: MemberView[];
  userId: string;
  /** Picking: the member finished the batch. Ranking: their ballot is in. */
  mode?: "picking" | "ranking";
  /** Cards in this member's deck (picking). */
  total?: number;
  /** The host ends the batch for everyone (picking) or decides with the ballots in (ranking). */
  onEnd: () => Promise<void>;
  /**
   * Picking: the server never heard that this member finished (the retries
   * ran out). The screen says so and offers another try, and stops showing
   * the member as done unless the server's row says they are.
   */
  sendError?: { retrying: boolean; onRetry: () => void } | null;
};

function joinNames(names: string[]): string {
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The host's note: "Spots Nia hasn’t seen will count as a no from them." */
function pendingNote(names: string[]): string {
  if (names.length === 0) return "";
  return `Spots ${joinNames(names)} ${names.length === 1 ? "hasn’t" : "haven’t"} seen will count as a no from them.`;
}

/**
 * Done and waiting (docs/design/09-done): this member finished the batch,
 * the group's progress updates live (done or still picking, never votes),
 * and the host can end picking for everyone. Once everyone is done the
 * server tallies and the status moves on; "Everyone's done" shows for the
 * moment in between.
 */
export function DoneView({ session, members, userId, mode = "picking", total = 0, onEnd, sendError = null }: DoneViewProps) {
  const isHost = session.host_id === userId;
  const ranking = mode === "ranking";
  const [ending, setEnding] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The viewer counts as done at once (the server is being told), unless telling it failed.
  const isDone = (m: MemberView) =>
    (m.user_id === userId && !sendError) || (ranking ? m.done_ranking : m.done_swiping);
  const doneCount = members.filter(isDone).length;
  const everyoneDone = members.length > 0 && doneCount === members.length;
  // Who the host would be ending it for. Never the viewer: they are through
  // their own deck even when the server hasn't heard so yet.
  const pending = members.filter((m) => m.user_id !== userId && !isDone(m)).map((m) => m.display_name);

  async function endPicking() {
    if (ending) return;
    setEnding(true);
    setError(null);
    try {
      await onEnd();
    } catch (err) {
      setError(err instanceof Error ? err.message : ranking ? "Couldn’t decide." : "Couldn’t end picking.");
    } finally {
      setEnding(false);
    }
  }

  return (
    <FlowScreen
      bodyClassName="gap-6 pt-4 pb-6"
      footerClassName="flex flex-col gap-2.5"
      footer={
        isHost && !everyoneDone ? (
          <>
            <span className="text-[13px] font-bold text-quiet">Host controls</span>
            <Button
              variant="secondary"
              onClick={endPicking}
              loading={ending}
              loadingLabel="Ending…"
              className="h-[52px] w-full text-base"
            >
              {ranking ? `Decide without ${joinNames(pending)}` : "End picking for everyone"}
            </Button>
            {error ? (
              <p role="alert" className="flex items-center justify-center gap-1.5 text-[13px] font-bold text-[#A3271B]">
                <AlertIcon size={15} className="shrink-0" />
                {error}
              </p>
            ) : (
              <p className="text-center text-[13px] font-medium text-quiet">
                {ranking ? "The winner is picked from the rankings already in." : pendingNote(pending)}
              </p>
            )}
          </>
        ) : undefined
      }
    >
      <div className="flex items-center justify-between gap-3">
        <span className="text-[13px] font-semibold text-quiet">{session.name}</span>
        <span className="flex h-8 items-center rounded-full bg-surface px-3 text-[13px] font-bold shadow-[0_1px_2px_rgba(42,28,21,0.08)]">
          {ranking ? "Ranking" : "Picking"}
        </span>
      </div>

      <div className="flex flex-col gap-3">
        <span
          className="flex size-16 items-center justify-center rounded-[22px] bg-accent-soft text-accent-text"
          aria-hidden="true"
        >
          <CheckIcon size={30} strokeWidth={3} />
        </span>
        {sendError ? (
          <>
            <h1 className="text-[34px] leading-[1.08] font-display font-normal tracking-[-0.01em]">
              {everyoneDone ? "Everyone’s done" : "You’re done picking"}
            </h1>
            <p role="alert" className="flex items-start gap-2 text-base leading-[1.45] font-bold text-[#A3271B]">
              <AlertIcon size={18} className="mt-[3px] shrink-0" />
              {everyoneDone
                ? "We couldn’t tally the group’s picks. Check your connection and try again."
                : "We couldn’t tell the group you’re done. Check your connection and try again."}
            </p>
            <Button
              variant="secondary"
              onClick={sendError.onRetry}
              loading={sendError.retrying}
              loadingLabel="Trying again…"
              className="mt-1 h-[52px] w-full text-base"
            >
              Try again
            </Button>
          </>
        ) : everyoneDone ? (
          <>
            <h1 className="text-[34px] leading-[1.08] font-display font-normal tracking-[-0.01em]">
              {ranking ? "Everyone’s in" : "Everyone’s done"}
            </h1>
            <p className="text-base leading-[1.45] font-medium text-quiet">
              {ranking ? "Picking the winner…" : "Tallying the group’s picks…"}
            </p>
          </>
        ) : ranking ? (
          <>
            <h1 className="text-[34px] leading-[1.08] font-display font-normal tracking-[-0.01em]">Your ranking is in</h1>
            <p className="text-base leading-[1.45] font-medium text-quiet">
              Saved. Sit tight while the last ranking comes in.
            </p>
          </>
        ) : (
          <>
            <h1 className="text-[34px] leading-[1.08] font-display font-normal tracking-[-0.01em]">You’re done picking</h1>
            <p className="text-base leading-[1.45] font-medium text-quiet">
              You went through all {total} {total === 1 ? "spot" : "spots"}. Nice.
            </p>
          </>
        )}
      </div>

      <section
        aria-labelledby="group-title"
        className="flex flex-col gap-3 rounded-card bg-surface px-[18px] pt-4 pb-4 shadow-[0_1px_3px_rgba(42,28,21,0.07)]"
      >
        <div className="flex items-baseline justify-between">
          <h2 id="group-title" className="text-[17px] font-extrabold">
            The group
          </h2>
          <span aria-live="polite" className="text-sm font-bold">
            {doneCount} of {members.length} done
          </span>
        </div>
        <div className="flex gap-1.5" aria-hidden="true">
          {members.map((m) => (
            <span
              key={m.user_id}
              className={`h-1.5 flex-1 rounded-full ${isDone(m) ? "bg-accent" : "bg-track"}`}
            />
          ))}
        </div>
        <ul>
          {members.map((m) => {
            const isMe = m.user_id === userId;
            return (
              <li key={m.user_id} className="flex min-h-[52px] items-center gap-3">
                <Avatar name={m.display_name} color={toPersonColor(m.color)} size={36} text={isMe ? "You" : undefined} />
                <span className="min-w-0 flex-1 truncate text-base font-bold">{isMe ? "You" : m.display_name}</span>
                {isDone(m) ? (
                  <span className="flex items-center gap-[5px] text-[13px] font-bold text-[#2E6B57]">
                    <CheckIcon size={16} strokeWidth={3} />
                    Done
                  </span>
                ) : (
                  <span className="text-[13px] font-bold text-quiet">
                    {/* The viewer is only ever "not done" here when the server never heard from them. */}
                    {isMe ? "Not sent yet" : ranking ? "Still ranking" : "Still picking"}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
        <p className="flex items-center gap-2 text-[13px] font-semibold text-quiet">
          <LockIcon size={15} />
          Nobody can see anyone’s votes.
        </p>
      </section>

      <p className="flex items-start gap-3 text-[15px] leading-[1.45] font-semibold">
        <ArrowRightIcon size={20} className="mt-0.5 shrink-0" />
        {ranking
          ? "Once everyone has ranked, we’ll announce where you’re eating."
          : everyoneDone
            ? "Next, the group ranks the finalists in the session’s voting method."
            : "Once everyone finishes, the spots the group liked become finalists, and you’ll rank them."}
      </p>
    </FlowScreen>
  );
}
