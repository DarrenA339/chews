-- Transition commits: every status change and the writes it depends on in
-- one function, so they commit together or not at all.
--
-- Until now each transition claimed sessions.status with a conditional
-- update and then made several separate Data API writes, so a failure in
-- between left the session half-changed (a new batch number with no cards, a
-- finished session with no winner, scores readable before the result). A
-- function call is one transaction: a failed statement rolls the claim back
-- with everything else, and the retry starts from where the session was.
--
-- The rules stay in TypeScript (lib/deal.ts, lib/finish-batch.ts,
-- lib/finish-ranking.ts, lib/voting.ts). These functions only write what the
-- server computed, behind the same conditional check on status and batch as
-- before, and return whether the caller won the claim.
--
-- They live in public because the server calls them through the Data API
-- (admin.rpc), which does not expose private. Only service_role may execute
-- them: security invoker, so the secret key's own table privileges apply,
-- and nothing is granted to authenticated or anon.

-- ---------------------------------------------------------------------------
-- Deal a batch: start (lobby), the host's deal and widen (deciding), and the
-- automatic next batch (swiping)
-- ---------------------------------------------------------------------------

create function public.commit_deal(
  p_session_id  uuid,
  p_from        public.session_status,
  p_batch       integer,
  p_search_body jsonb,
  p_page_token  text,
  p_filters     jsonb,
  p_fresh       jsonb,
  p_pool        jsonb,
  p_adds        text[],
  p_yes         jsonb,
  p_idle        uuid[]
)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  v_batch integer := p_batch + 1;
  v_idle  uuid[] := coalesce(p_idle, '{}'::uuid[]);
begin
  -- The claim: only while the session is still where the caller read it.
  update public.sessions
     set status      = 'swiping',
         batch       = v_batch,
         search_body = p_search_body,
         page_token  = p_page_token,
         filters     = coalesce(p_filters, filters)
   where id = p_session_id
     and status = p_from
     and batch = p_batch;
  if not found then
    return false;
  end if;

  -- New suggestions: the ones dealt now carry the batch, the spares wait in
  -- the pool with none. created_at keeps Google's order.
  insert into public.restaurants (session_id, place_id, source, batch, data, created_at)
  select p_session_id,
         f.place_id,
         'suggested'::public.restaurant_source,
         case when f.dealt then v_batch end,
         f.data,
         f.created_at
    from jsonb_to_recordset(coalesce(p_fresh, '[]'::jsonb))
         as f(place_id text, data jsonb, dealt boolean, created_at timestamptz)
  on conflict (session_id, place_id) do nothing;

  -- Pooled suggestions dealt now: the batch number and the data with its photo.
  update public.restaurants r
     set batch = v_batch,
         data  = p.data
    from jsonb_to_recordset(coalesce(p_pool, '[]'::jsonb)) as p(place_id text, data jsonb)
   where r.session_id = p_session_id
     and r.place_id = p.place_id
     and r.source = 'suggested'
     and r.batch is null;

  -- The group's adds in this batch.
  update public.restaurants
     set batch = v_batch
   where session_id = p_session_id
     and source = 'member'
     and batch is null
     and place_id = any (coalesce(p_adds, '{}'::text[]));

  -- Each adder's automatic yes; a swipe that already exists is left alone.
  insert into public.swipes (session_id, user_id, place_id, value)
  select p_session_id, y.user_id, y.place_id, 'yes'::public.swipe_value
    from jsonb_to_recordset(coalesce(p_yes, '[]'::jsonb)) as y(user_id uuid, place_id text)
  on conflict (session_id, user_id, place_id) do nothing;

  -- A new batch drops the finalists; the next tally finds new ones.
  delete from public.results where session_id = p_session_id;

  -- Nobody is done with the new batch, except members with nothing to swipe.
  update public.members
     set done_swiping = (user_id = any (v_idle))
   where session_id = p_session_id
     and done_swiping is distinct from (user_id = any (v_idle));

  return true;
end;
$$;

comment on function public.commit_deal(uuid, public.session_status, integer, jsonb, text, jsonb, jsonb, jsonb, text[], jsonb, uuid[]) is
  'Deals batch p_batch + 1 in one transaction: claims the session from (p_from, p_batch), writes the cards, the automatic yeses and the done flags, and drops the finalists. p_filters, when given, replaces the filters (widen). False when the session had moved on. Server only.';

-- ---------------------------------------------------------------------------
-- Finish a batch: the tally found a winner, finalists, or nothing left
-- ---------------------------------------------------------------------------

create function public.commit_batch_result(
  p_session_id uuid,
  p_batch      integer,
  p_status     public.session_status,
  p_finalists  text[],
  p_winner     text,
  p_runner_up  text,
  p_end_for_all boolean
)
returns boolean
language plpgsql
set search_path = ''
as $$
begin
  if p_status not in ('deciding', 'ranking', 'done') then
    raise exception 'commit_batch_result: a batch ends in deciding, ranking or done, not %', p_status
      using errcode = 'check_violation';
  end if;

  update public.sessions
     set status = p_status
   where id = p_session_id
     and status = 'swiping'
     and batch = p_batch;
  if not found then
    return false;
  end if;

  insert into public.results (session_id, finalists, scores, winner_place_id, runner_up_place_id)
  values (p_session_id, p_finalists, '{}'::jsonb, p_winner, p_runner_up)
  on conflict (session_id) do update
     set finalists          = excluded.finalists,
         scores             = excluded.scores,
         winner_place_id    = excluded.winner_place_id,
         runner_up_place_id = excluded.runner_up_place_id;

  -- The host ended picking: everyone is done with this batch.
  if p_end_for_all then
    update public.members
       set done_swiping = true
     where session_id = p_session_id
       and not done_swiping;
  end if;

  return true;
end;
$$;

comment on function public.commit_batch_result(uuid, integer, public.session_status, text[], text, text, boolean) is
  'Ends batch p_batch in one transaction: claims swiping to p_status (deciding, ranking or done) and writes the result row. False when the session had moved on. Server only.';

-- ---------------------------------------------------------------------------
-- Go with it: the host makes the only finalist the winner
-- ---------------------------------------------------------------------------

create function public.commit_go_with_it(
  p_session_id uuid,
  p_batch      integer,
  p_winner     text
)
returns boolean
language plpgsql
set search_path = ''
as $$
begin
  update public.sessions
     set status = 'done'
   where id = p_session_id
     and status = 'deciding'
     and batch = p_batch;
  if not found then
    return false;
  end if;

  update public.results
     set winner_place_id    = p_winner,
         runner_up_place_id = null
   where session_id = p_session_id
     and finalists = array[p_winner];
  if not found then
    -- Raising undoes the claim: a session never ends without its winner.
    raise exception 'commit_go_with_it: % is not the only finalist', p_winner
      using errcode = 'check_violation';
  end if;

  return true;
end;
$$;

comment on function public.commit_go_with_it(uuid, integer, text) is
  'Ends the session from deciding with its single finalist as the winner, in one transaction. False when the session had moved on; raises when p_winner is not the only finalist. Server only.';

-- ---------------------------------------------------------------------------
-- Finish ranking: the final order, the scores and done together
-- ---------------------------------------------------------------------------

create function public.commit_ranking(
  p_session_id uuid,
  p_finalists  text[],
  p_scores     jsonb,
  p_winner     text,
  p_runner_up  text
)
returns boolean
language plpgsql
set search_path = ''
as $$
begin
  update public.sessions
     set status = 'done'
   where id = p_session_id
     and status = 'ranking';
  if not found then
    return false;
  end if;

  insert into public.results (session_id, finalists, scores, winner_place_id, runner_up_place_id)
  values (p_session_id, p_finalists, coalesce(p_scores, '{}'::jsonb), p_winner, p_runner_up)
  on conflict (session_id) do update
     set finalists          = excluded.finalists,
         scores             = excluded.scores,
         winner_place_id    = excluded.winner_place_id,
         runner_up_place_id = excluded.runner_up_place_id;

  return true;
end;
$$;

comment on function public.commit_ranking(uuid, text[], jsonb, text, text) is
  'Ends the final round in one transaction: claims ranking to done and writes the final order, scores, winner and runner-up, so scores are never readable before the result and a caller that lost the claim writes nothing. Server only.';

-- ---------------------------------------------------------------------------
-- Grants: the secret key only
-- ---------------------------------------------------------------------------

revoke all on function public.commit_deal(uuid, public.session_status, integer, jsonb, text, jsonb, jsonb, jsonb, text[], jsonb, uuid[]) from public, anon, authenticated;
revoke all on function public.commit_batch_result(uuid, integer, public.session_status, text[], text, text, boolean) from public, anon, authenticated;
revoke all on function public.commit_go_with_it(uuid, integer, text) from public, anon, authenticated;
revoke all on function public.commit_ranking(uuid, text[], jsonb, text, text) from public, anon, authenticated;

grant execute on function public.commit_deal(uuid, public.session_status, integer, jsonb, text, jsonb, jsonb, jsonb, text[], jsonb, uuid[]) to service_role;
grant execute on function public.commit_batch_result(uuid, integer, public.session_status, text[], text, text, boolean) to service_role;
grant execute on function public.commit_go_with_it(uuid, integer, text) to service_role;
grant execute on function public.commit_ranking(uuid, text[], jsonb, text, text) to service_role;
