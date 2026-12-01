-- mark_done_swiping: a member finished the batch they were on.
--
-- done-swiping used to flip members.done_swiping without knowing which batch
-- the phone meant. A request sent for batch N that arrived after batch N + 1
-- was dealt marked the member done for a batch they had never seen. The
-- route now passes the batch the client is on, and this function does
-- nothing unless the session is still swiping on exactly that batch.
--
-- The check and the flip have to be one transaction, or a deal could land
-- between them: commit_deal resets every done flag as it moves the batch
-- on. So the session row is locked first. FOR NO KEY UPDATE conflicts with
-- commit_deal's and commit_batch_result's update of that row, which makes
-- each wait for the other: a deal already under way finishes, and the
-- re-checked row no longer matches the old batch.
--
-- The same lock puts two members' calls in a line. Without it, two members
-- finishing at the same moment would each flip their own flag and count the
-- other as still picking (neither sees the other's uncommitted flip), both
-- would be told someone is left, and nobody would run the tally. In a line,
-- the second one counts after the first has committed and sees nobody left.
-- (It is not FOR UPDATE, so inserts that reference the session, such as a
-- join or a new restaurant row, are not held up.)
--
-- Returns one row: is_member (false: not in this session, nothing done),
-- is_current (false: the session is not swiping on p_batch, nothing done),
-- and remaining, the members still picking after this call. The caller runs
-- the tally when remaining is 0, whether or not this call did the flip, so
-- a repeat after a failed tally runs it again.
--
-- Server only, like the transition commits: in public for admin.rpc,
-- security invoker, executable by service_role alone.

create function public.mark_done_swiping(
  p_session_id uuid,
  p_user_id    uuid,
  p_batch      integer
)
returns table (is_member boolean, is_current boolean, remaining integer)
language plpgsql
set search_path = ''
as $$
declare
  v_remaining integer;
begin
  if not exists (
    select 1 from public.members m
     where m.session_id = p_session_id and m.user_id = p_user_id
  ) then
    return query select false, false, 0;
    return;
  end if;

  perform 1
     from public.sessions s
    where s.id = p_session_id
      and s.status = 'swiping'
      and s.batch = p_batch
      for no key update;
  if not found then
    return query select true, false, 0;
    return;
  end if;

  update public.members m
     set done_swiping = true
   where m.session_id = p_session_id
     and m.user_id = p_user_id
     and not m.done_swiping;

  select count(*)::integer into v_remaining
    from public.members m
   where m.session_id = p_session_id
     and not m.done_swiping;

  return query select true, true, v_remaining;
end;
$$;

comment on function public.mark_done_swiping(uuid, uuid, integer) is
  'Marks a member done with batch p_batch, only while the session is swiping on that batch, and returns how many members are still picking. Does nothing for an old batch. Server only.';

revoke all on function public.mark_done_swiping(uuid, uuid, integer) from public, anon, authenticated;
grant execute on function public.mark_done_swiping(uuid, uuid, integer) to service_role;
