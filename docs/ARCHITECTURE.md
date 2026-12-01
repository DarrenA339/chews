# Chews architecture

A guide to how Chews works, for a developer who knows Next.js and Postgres but is new to this repo. The code is the source of truth. `docs/SPEC.md` records intent; where the two differ, this guide says so (collected in [Known gaps and risks](#10-known-gaps-and-risks)). Paths are relative to the repo root, and `file:a-b` means lines a to b. Written against commit `448b00e` (2026-11-27).

## 1. Overview

Chews takes a group of up to 8 friends from "where should we eat?" to one restaurant. A host creates a session with filters and a starting area. Friends join from a link or a 6-character code with no account (anonymous Supabase sign-in). In the lobby everyone adds spots they want. The host starts picking, and the server deals cards in batches: the group's adds plus Google Places suggestions. Everyone swipes yes, no or veto. After each batch the server tallies the swipes. A unanimous yes wins outright. Otherwise the host either sends the finalists to a final round (plurality, Borda or quadratic, chosen in the lobby) or deals another batch. The server scores the final round and shows the winner.

The user journey:

1. **Create.** The host fills in `/new` and gets a session and join code (`app/new/create-form.tsx:133-161`, `app/api/sessions/route.ts:45-120`).
2. **Join.** A friend opens `/s/CODE`, picks a name, color and location, and joins through the `join_session` RPC (`app/s/[code]/join-form.tsx:107-129`).
3. **Add.** In the lobby and on the Explore map, members search Google and add spots; guests mark themselves ready (`app/s/[code]/explore/explore.tsx:256-293`, `app/s/[code]/lobby.tsx:149-164`).
4. **Swipe.** The host taps Start. The server deals batch 1 and everyone swipes their own shuffled deck (`app/api/sessions/[id]/start/route.ts`, `app/s/[code]/swipe/swipe-screen.tsx`).
5. **Decide.** When everyone is done, the server tallies. The host picks Final round, Go with it, Deal N more or Widen (`lib/finish-batch.ts:64-123`, `app/s/[code]/deciding/deciding-view.tsx:114-133`).
6. **Final round and winner.** Everyone submits a ballot; the server scores it and moves to `done` (`app/api/sessions/[id]/ballot/route.ts`, `lib/finish-ranking.ts:51-78`, `app/s/[code]/winner/winner-view.tsx`).

## 2. System context

```mermaid
flowchart LR
  subgraph Client["Browser (untrusted)"]
    UI["React client components<br/>publishable key + NEXT_PUBLIC_MAPS_KEY"]
    MapsJS["Maps JavaScript API<br/>(@vis.gl/react-google-maps)"]
  end
  subgraph Vercel["Next.js on Vercel (trusted)"]
    Pages["Server components<br/>session-gate, explore-gate"]
    Routes["Route handlers<br/>/api/sessions/** and /api/places/**"]
    Keys[("SUPABASE_SECRET_KEY<br/>GOOGLE_PLACES_API_KEY")]
  end
  subgraph Supabase
    Auth["Anonymous auth"]
    DB[("Postgres + RLS")]
    RT["Realtime<br/>postgres_changes"]
  end
  Places["Google Places API (New)"]

  UI -- "sign-in, RLS reads, swipes insert/update,<br/>members.ready, join_session RPC" --> DB
  UI -- "signInAnonymously" --> Auth
  RT -- "sessions, members, restaurants events" --> UI
  UI -- "fetch /api/*" --> Routes
  UI --> MapsJS
  Pages -- "cookie client (RLS) or secret key" --> DB
  Routes -- "secret key (bypasses RLS)" --> DB
  Routes -- "X-Goog-Api-Key + FieldMask" --> Places
  Keys -.-> Routes
```

The trust boundary is the edge of the "Browser" box. The browser holds only `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `NEXT_PUBLIC_MAPS_KEY` and `NEXT_PUBLIC_MAP_ID`. The two secrets are read only in `server-only` modules: `lib/supabase/admin.ts:1-23` and `lib/places/google.ts:1,107-109`.

| Path | What goes over it | Where |
| --- | --- | --- |
| Browser → Supabase directly | Anonymous sign-in; RLS reads of `sessions`, `members`, `restaurants` and the member's own `adds`; swipe insert/update; `members.ready` update; `join_session` RPC; Realtime | `lib/supabase/browser.ts:9-47`, `app/s/[code]/use-session-live.ts:58-137`, `app/s/[code]/swipe/swipes.ts:25-43`, `app/s/[code]/lobby.tsx:149-164`, `app/s/[code]/join-form.tsx:107-116` |
| Browser → route handler → Supabase (secret key) and Google | Creating sessions, lobby settings, adds, dealing, tallying, ballots, winners, galleries, all Places lookups | `app/s/[code]/session-api.ts` (every client fetch), `app/api/**` |
| Server component → Supabase | The session gate reads as the visitor through cookies (RLS). For a non-member it reads the join preview with the secret key | `app/s/[code]/session-gate.tsx:36-175` |
| Browser → Google Maps JS | Map tiles and markers only; no Places calls | `app/s/[code]/swipe/map-strip.tsx:38`, `app/s/[code]/explore/explore-map.tsx` |

`proxy.ts:11-42` refreshes the Supabase auth cookies on every page request with the publishable key.

## 3. Codebase map

| Folder or group | Job | Key files | Depends on it |
| --- | --- | --- | --- |
| `app/` (top level) | Root layout, Welcome page, manifest, join-by-code | `layout.tsx`, `page.tsx`, `join-with-code.tsx`, `welcome-hero.tsx`, `use-reset-on-return.ts` | Every page (layout mounts `ToastProvider` and `AppShell`, `app/layout.tsx:39-41`) |
| `app/new/` | Create a session | `create-form.tsx`, `page.tsx` | Calls `POST /api/sessions` |
| `app/s/[code]/` | The session page: a server gate picks Join, Lobby, Swipe, Deciding, Ranking or Winner by `sessions.status` | `page.tsx`, `session-gate.tsx`, `use-session-live.ts`, `session-api.ts`, `lobby.tsx`, `join-form.tsx` | Linked from Create and Join |
| `app/s/[code]/explore/` | Lobby-only map search, add, details sheet, gallery | `explore.tsx`, `explore-gate.tsx`, `details-sheet.tsx`, `use-gallery.ts`, `use-snap-sheet.ts` | The swipe screen and winner view reuse `details-sheet.tsx` |
| `app/s/[code]/{swipe,deciding,ranking,winner}/` | One folder per status view | `swipe-screen.tsx`, `swipe-card.tsx`, `swipes.ts`, `done-view.tsx`, `deciding-view.tsx`, `ranking-view.tsx`, `winner-view.tsx` | `session-gate.tsx` |
| `app/api/sessions/**` | Every write that needs the secret key or decides an outcome | `route.ts` (create), `[id]/route.ts` (PATCH), `start`, `deal`, `done-swiping`, `end-swiping`, `final-round`, `go-with-it`, `widen`, `ballot`, `end-ranking`, `add`, `add/[placeId]`, `photos` | `app/s/[code]/session-api.ts`, `create-form.tsx` |
| `app/api/places/**` | Google lookups for the browser: autocomplete, explore search, starting-area lookup | `autocomplete/route.ts`, `search/route.ts`, `area/route.ts`, `area/[placeId]/route.ts` | `explore.tsx`, `components/ui/area-field.tsx` |
| `lib/` (rules) | Pure rules with tests: voting, deck building, dealing, finishing, adds, gallery | `voting.ts`, `deck.ts`, `deal.ts`, `finish-batch.ts`, `finish-ranking.ts`, `adds.ts`, `gallery.ts` (each with `*.test.ts`) | API routes; the swipe screen uses `buildMemberDeck` |
| `lib/` (shared helpers) | Filters model, restaurant data reader, people colors, lobby copy, join codes, API helpers | `session-filters.ts`, `restaurants.ts`, `people.ts`, `lobby-copy.ts`, `join-code.ts`, `api.ts`, `snap-points.ts`, `fixtures.ts` (off) | UI and routes |
| `lib/places/` | Only module that calls Google, plus pure mapping and filter judging | `google.ts`, `fields.ts`, `calls.ts`, `place.ts`, `attributes.ts`, `cuisines.ts` | Places and session routes, `lib/deal.ts`, `lib/adds.ts` |
| `lib/supabase/` | Supabase clients and the real stores behind the rule modules' ports | `browser.ts`, `server.ts`, `admin.ts`, `env.ts`, `visitor.ts`, `deal-store.ts`, `finish-store.ts`, `rank-store.ts`, `add-store.ts`, `gallery-store.ts` | Routes, gate, client components |
| `lib/database.types.ts` | Generated types for the schema | — | Almost everything |
| `components/layout/` | Responsive shells: `AppShell`, `FlowScreen`, `WideScreen`/`TwoColumn`, `Brand`, bottom-bar height reporting | `flow-screen.tsx`, `two-column.tsx`, `bottom-bar.tsx`, `use-desktop.ts` | Every screen |
| `components/ui/` | Primitives: sheet, toast, slider, segmented control, area field, avatar, button | `sheet.tsx`, `toast.tsx`, `area-field.tsx`, `segmented.tsx`, `slider.tsx` | Screens |
| `components/filters/` | The one filters editor | `filters-form.tsx` | Create, explore Filters sheet |
| `supabase/migrations/` | Schema, RLS, grants, triggers, RPC, transition commits; 9 migrations | see [Data model](#4-data-model) | `lib/database.types.ts`, `scripts/rls-check.mts` |
| `scripts/` | `rls-check.mts`: three anonymous users against the dev project prove the RLS and grant rules | `rls-check.mts` | `npm run rls:check` |
| `docs/` | Spec, brand notes, this guide | `SPEC.md`, `brand/README.md`, `ARCHITECTURE.md` | Humans |

How they fit: a request to `/s/CODE` hits `session-gate.tsx`, which reads through RLS and renders one client view. That view keeps itself fresh with `use-session-live.ts` (Realtime plus RLS refetches) and changes state by calling `/api/sessions/...` through `session-api.ts`. Each route checks auth and the host, then hands real stores from `lib/supabase/*-store.ts` and a Google client from `lib/places/google.ts` to a pure rule module (`lib/deal.ts`, `lib/finish-batch.ts`, `lib/adds.ts`, ...). The rule modules depend only on small interfaces (`DealStore`, `FinishStore`, `RankStore`, `AddStore`, `GalleryStore`, `PlacesPort`), so their tests run against in-memory fakes. `lib/voting.ts` sits at the bottom, imported only by the finish modules and the ballot route.

## 4. Data model

Built from the migrations: `20261106070756_initial_schema.sql`, `20261107011345_schema_catch_up.sql`, `20261107013300_session_flow.sql`, `20261107071210_add_deciding_status.sql`, `20261116080523_place_photos.sql` and `20261125000829_ready_batch_size_deck_mix.sql`. `rankings` and `sessions.suggestions_on` existed once and were dropped (`schema_catch_up.sql:105-109`, `ready_batch_size_deck_mix.sql:46-48`).

```mermaid
erDiagram
  AUTH_USERS ||--o{ SESSIONS : hosts
  AUTH_USERS ||--o{ MEMBERS : "is"
  SESSIONS ||--o{ MEMBERS : has
  SESSIONS ||--o{ RESTAURANTS : holds
  SESSIONS ||--o| RESULTS : "ends with"
  SESSIONS ||--o{ PLACE_PHOTOS : caches
  MEMBERS ||--o{ SWIPES : casts
  MEMBERS ||--o{ ADDS : makes
  MEMBERS ||--o| BALLOTS : submits
  RESTAURANTS ||--o{ SWIPES : "voted on"
  RESTAURANTS ||--o{ ADDS : "added as"

  SESSIONS {
    uuid id PK
    text code UK "6 chars A-Z0-9"
    uuid host_id FK
    text name
    session_status status "lobby swiping deciding ranking done"
    jsonb filters
    float8 center_lat
    float8 center_lng
    int batch "batches dealt so far"
    smallint batch_size "1 to 20, default 10"
    deck_mix deck_mix "default mostly_adds"
    voting_method voting_method "default borda"
    jsonb search_body "body plus nearbyNext"
    text page_token
  }
  MEMBERS {
    uuid session_id PK
    uuid user_id PK
    text display_name
    smallint color "1 to 8, unique per session"
    float8 lat
    float8 lng
    int vetoes_left "default 2"
    bool ready
    bool done_swiping
    bool done_ranking
  }
  RESTAURANTS {
    uuid session_id PK
    text place_id PK
    restaurant_source source "member or suggested"
    int batch "null until dealt"
    jsonb data
  }
  SWIPES {
    uuid session_id PK
    uuid user_id PK
    text place_id PK
    swipe_value value "yes no veto"
  }
  ADDS {
    uuid session_id PK
    uuid user_id PK
    text place_id PK
  }
  BALLOTS {
    uuid session_id PK
    uuid user_id PK
    jsonb payload "pick, ordering or votes"
  }
  RESULTS {
    uuid session_id PK
    text_array finalists
    jsonb scores
    text winner_place_id
    text runner_up_place_id
  }
  PLACE_PHOTOS {
    uuid session_id PK
    text place_id PK
    jsonb photos
  }
```

All tables also have `created_at` (`members` has `joined_at`). Swipes and adds reference both `members (session_id, user_id)` and `restaurants (session_id, place_id)` with cascading deletes (`initial_schema.sql:84-85`, `schema_catch_up.sql:71-72`).

### Who can read and write what

`authenticated` is the role every signed-in user has, including anonymous ones. `anon` gets nothing, and `service_role` (the secret key) gets everything (`initial_schema.sql:213-237`). Membership checks go through `private.is_session_member`, a security-definer function in a schema the Data API does not expose (`initial_schema.sql:129-148`).

| Table | Member can read | Member can write | Why |
| --- | --- | --- | --- |
| `sessions` | Their own session (host or member) (`initial_schema.sql:151-153`) | Nothing; no update grant (`ready_batch_size_deck_mix.sql:14-15`) | Status, batch, search state and settings decide outcomes, so only routes write them. Lobby settings go through `PATCH /api/sessions/[id]` |
| `members` | Every member of their session (`initial_schema.sql:158-160`) | Update own row, columns `display_name`, `lat`, `lng`, `ready` only (`initial_schema.sql:166-169,221`, `ready_batch_size_deck_mix.sql:26`). No insert (`session_flow.sql:129`) | Joining must go through `join_session` so the 8-person cap and unique colors hold. `vetoes_left` and the done flags are server-owned |
| `restaurants` | Every row in their session, dealt or not (`initial_schema.sql:172-174`) | Nothing | Places data is fetched and stored only by the server |
| `swipes` | Own rows only (`initial_schema.sql:177-188`) | Insert `(session_id, user_id, place_id, value)`, update `(value)` on own rows (`initial_schema.sql:225-227`). No delete | Hides tallies at the database level. The veto trigger (below) enforces the cap |
| `adds` | Own rows only (`schema_catch_up.sql:174-176`) | Nothing (`schema_catch_up.sql:188-190`) | "You added this" without revealing who added anything else |
| `ballots` | Own row only (`schema_catch_up.sql:179-181`) | Nothing | The quadratic budget and the finalist set must be checked on the server. A check constraint allows exactly one of `{pick}`, `{ordering}`, `{votes}` (`schema_catch_up.sql:93-99`) |
| `results` | Their session's row, all columns (`initial_schema.sql:205-207,233`) | Nothing | The result screen reads it. See [risks](#10-known-gaps-and-risks) on what it shows before `done` |
| `place_photos` | Nothing (no grant, RLS on with no policy) (`place_photos.sql:20-23`) | Nothing | Read and written only by `POST /api/sessions/[id]/photos` after it checks membership |

Database-side rules besides policies:

- **Veto cap.** `private.enforce_veto_limit` runs before insert, update of `value`, or delete on `swipes`. It decrements `members.vetoes_left` with `where vetoes_left > 0` and raises `check_violation` when nothing was updated, and it refunds on veto → yes/no or delete (`schema_catch_up.sql:118-161`).
- **Ready reset.** `sessions_reset_ready` clears `members.ready` when status leaves `lobby` (`ready_batch_size_deck_mix.sql:54-73`).
- **`join_session`.** A security-definer RPC that locks the session row, refuses `done` and full sessions, picks a free color, and rounds lat/lng to 3 decimals (`session_flow.sql:48-120`).
- **Transition commits.** `commit_deal`, `commit_batch_result`, `commit_go_with_it` and `commit_ranking` (`transition_commits.sql`): each claims a status change with a conditional update and writes everything that depends on it in the same transaction, returning whether it won. Security invoker, in `public` so `admin.rpc` reaches them, executable only by `service_role` (see [Session lifecycle](#5-session-lifecycle)).
- **`mark_done_swiping`.** Marks a member done with the batch their phone named, only while the session is swiping on that batch, and returns how many are still picking (`mark_done_swiping.sql`). It takes `for no key update` on the session row first, which keeps a deal's flag reset from landing between the check and the flip, and makes two members finishing together count one after the other. Same grants as the transition commits.
- **Realtime publication.** `sessions`, `members` (`initial_schema.sql:244`) and `restaurants` (`schema_catch_up.sql:200`).

## 5. Session lifecycle

`session_status` is `lobby, swiping, deciding, ranking, done`; `deciding` was added later, after `swiping` (`initial_schema.sql:20`, `add_deciding_status.sql:6`).

```mermaid
stateDiagram-v2
  [*] --> lobby: POST /api/sessions
  lobby --> swiping: start (commit_deal)
  swiping --> swiping: tally finds nothing, next batch (commit_deal)
  swiping --> deciding: tally finds finalists, or the area is exhausted (commit_batch_result)
  swiping --> ranking: tally finds several unanimous (commit_batch_result)
  swiping --> done: tally finds one unanimous (commit_batch_result)
  deciding --> swiping: deal or widen (commit_deal)
  deciding --> ranking: final-round
  deciding --> done: go-with-it (commit_go_with_it)
  ranking --> done: last ballot or end-ranking (commit_ranking)
  done --> [*]
```

The tally is not a stored state. `finishBatch` reads and tallies while the session is still `swiping`, writes nothing, and then makes one commit that moves the session to wherever `nextStep` points (`lib/finish-batch.ts`). The spec's diagram (`docs/SPEC.md`, "Session lifecycle") draws a separate "Tally" state and arrows like `Tally → Result`; in the database those are `swiping → done`, `swiping → ranking`, `swiping → deciding` and, for the automatic next batch, `swiping → swiping` with the batch number one higher.

Dealing, a batch's result, go-with-it and the end of ranking each make their claim and every write that depends on it inside one SQL function (`supabase/migrations/20261201045304_transition_commits.sql`), called with `admin.rpc`. The function does the conditional update first and returns `false` if it matched no row; otherwise it writes the rest in the same transaction, so a failed statement rolls the claim back too.

| Transition | Code | Conditional update | Race it prevents |
| --- | --- | --- | --- |
| lobby → swiping | `dealBatch` via `commitDeal` (`lib/deal.ts`, `lib/supabase/deal-store.ts`), SQL `commit_deal` | `where status = 'lobby' and batch = 0` | Two Start taps dealing two batch 1s. Google is called before the commit, so a loser wastes at most one search and writes nothing |
| swiping → deciding, ranking or done | `finishBatch` via `commitResult` (`lib/finish-batch.ts`, `lib/supabase/finish-store.ts`), SQL `commit_batch_result` | `where status = 'swiping' and batch = N` | The last two members finishing at once, or the host's End picking racing the last swipe: both may tally, one result lands |
| swiping → swiping, batch N + 1 | `finishBatch` calling `dealBatch` with `from: "swiping"` (same `commitDeal`) when nothing qualified | `where status = 'swiping' and batch = N` | Two finishers dealing two batches; a failed Google call leaving the group in `deciding` with nothing to decide |
| deciding → swiping | `dealBatch` (same `commitDeal`), called by `deal` or `widen` | `where status = 'deciding' and batch = N` | A double tap on Deal N more dealing two batches |
| deciding → ranking | `final-round` route (`app/api/sessions/[id]/final-round/route.ts:26-36`), a single update | `where status = 'deciding'` | Double tap |
| deciding → done | `go-with-it` route via `goWithIt` (`lib/supabase/finish-store.ts`), SQL `commit_go_with_it` | `where status = 'deciding' and batch = N` | Double tap; a session ending without its winner |
| ranking → done | `finishRanking` via `commitRanking` (`lib/finish-ranking.ts`, `lib/supabase/rank-store.ts`), SQL `commit_ranking` | `where status = 'ranking'` | The last ballot and the host's Decide without both ending the round; the loser writes no result |
| lobby settings | `PATCH /api/sessions/[id]` (`app/api/sessions/[id]/route.ts:70-81`) | `where status = 'lobby'` | Changing the method, batch size or mix after Start |
| member done flags | `done-swiping` via `doneSwiping` and `markDone` (`lib/finish-batch.ts`, `lib/supabase/finish-store.ts`), SQL `mark_done_swiping` | Session row locked `where status = 'swiping' and batch = N` (the batch the phone sent), then `done_swiping = true where not done_swiping` | A second tab or tap double-counting; a late request marking the member done for the next batch; two members finishing together each counting the other as still picking |

## 6. Key flows

Realtime works the same way in every flow. `use-session-live.ts` opens one channel per session with `postgres_changes` on `members`, `sessions` and `restaurants`, filtered by session (`use-session-live.ts:100-116`). On any event it refetches that table through RLS and never applies the payload (`:58-96`). When the refetched `sessions.status` differs from the status the hook mounted with, it calls `router.refresh()` and the gate renders the next view (`:65-68`). The diagrams below write this as "RT: event" followed by a refetch.

### 6a. Creating a session

```mermaid
sequenceDiagram
  participant H as Host browser
  participant API as Next routes
  participant G as Google Places
  participant SB as Supabase
  H->>SB: ensureSignedIn (getUser or signInAnonymously)
  H->>API: GET /api/places/area?q&token (debounced)
  API->>G: POST places:autocomplete, session token
  H->>API: GET /api/places/area/placeId?token
  API->>G: GET place details, location and formattedAddress
  API-->>H: label and lat/lng
  H->>API: POST /api/sessions (name, hostName, filters, center)
  API->>SB: auth.getUser via cookie
  API->>SB: insert sessions with secret key (retry code on 23505)
  API->>SB: insert host members row, color 1
  API-->>H: id and code
  H->>H: router.push /s/CODE
```

Sources: `create-form.tsx:114-161`, `components/ui/area-field.tsx:88-143`, `app/api/places/area/route.ts:20-49`, `app/api/places/area/[placeId]/route.ts:18-48`, `app/api/sessions/route.ts:45-120`. "Use my location" skips both Google calls and sets `centerFromDevice`, the only case in which the host's own lat/lng is stored (`route.ts:75-80`).

### 6b. Joining a session

```mermaid
sequenceDiagram
  participant F as Friend browser
  participant Gate as session-gate (server)
  participant SB as Supabase
  participant API as Next routes
  F->>Gate: GET /s/CODE
  Gate->>SB: sessions by code as visitor (RLS hides it)
  Gate->>SB: secret key read of name, host, members
  Gate-->>F: JoinForm preview
  opt typed starting area
    F->>API: area autocomplete and details (as in 6a)
  end
  F->>SB: ensureSignedIn
  F->>SB: rpc join_session(code, name, color, lat, lng)
  SB->>SB: lock session row, check cap, pick color, insert member
  SB-->>F: id and status only
  F->>Gate: router.refresh
  Gate-->>F: Lobby (now a member, RLS reads succeed)
  SB-->>F: RT: members event to everyone else
```

Sources: `session-gate.tsx:41-58,138-175`, `join-form.tsx:107-129`, `session_flow.sql:48-120`.

### 6c. Adding a spot

```mermaid
sequenceDiagram
  participant M as Member browser
  participant API as Next routes
  participant G as Google Places
  participant SB as Supabase
  M->>M: token = crypto.randomUUID() (once per typing session)
  loop each keystroke after 250 ms
    M->>API: GET /api/places/autocomplete?session&q&token
    API->>SB: RLS read of session (membership, status lobby)
    API->>G: POST places:autocomplete with sessionToken
  end
  M->>API: POST /api/sessions/id/add (placeId, sessionToken)
  API->>SB: RLS read of session
  API->>SB: find restaurants row (secret key)
  alt already in the session
    API->>SB: insert adds row only, no Google call
  else new card
    API->>SB: count member spots (cap 40)
    API->>G: GET place details, full card mask, same token
    API->>G: GET photo media, skipHttpRedirect
    API->>SB: insert restaurants (source member, batch null)
    API->>SB: insert adds row
  end
  API-->>M: restaurant, joined
  M->>SB: refetch restaurants and own adds
  SB-->>M: RT: restaurants event to all members
```

Sources: `explore.tsx:127-129,161-200,256-293`, `app/api/places/autocomplete/route.ts:22-70`, `app/api/sessions/[id]/add/route.ts:18-67`, `lib/adds.ts:67-114`. `adds` is not in the Realtime publication, so the adder refetches after their own add. Picking a query prediction or pressing Enter runs one Text Search (`GET /api/places/search`) instead and clears the token (`explore.tsx:205-217`). Opening a details sheet posts `/photos` (see 8).

### 6d. Starting and dealing a batch

```mermaid
sequenceDiagram
  participant H as Host browser
  participant API as start or deal route
  participant G as Google Places
  participant SB as Supabase
  participant O as Other members
  H->>API: POST /api/sessions/id/start
  API->>SB: read session, check host and status lobby
  API->>SB: list adds, restaurants, pool (secret key)
  opt pool shorter than the suggestions share
    API->>G: POST places:searchText (stored body, page token)
    opt filters left it short
      API->>G: one extra searchText page
    end
    opt pages ran out
      API->>G: POST places:searchNearby per sub-circle until full
    end
  end
  API->>G: photo media per dealt suggestion (5 at a time)
  API->>SB: rpc commit_deal (one transaction): claim swiping and batch+1 with search_body and page_token,
  Note over API,SB: insert dealt and spare suggestions, stamp pool and adds, adders' automatic yes, reset done flags (idle members done), drop finalists
  API-->>H: batch, cards, exhausted
  SB-->>O: RT: sessions, restaurants, members events
  O->>O: refetch, status changed, router.refresh to SwipeScreen
```

Sources: `app/api/sessions/[id]/start/route.ts:18-66`, `lib/deal.ts:153-290`. The deal route is the same call from `deciding` (`app/api/sessions/[id]/deal/route.ts`); the commit deletes the `results` row along with everything else. Widen deals with `filters.distanceMi` one step wider and the search started over, and passes the new filters to the same commit (`widen/route.ts`, `saveFilters` in `lib/deal.ts`), so they are saved only if the batch is. When the wider search finds nothing to deal, the filters are saved alone with one conditional update, so the next widen goes a step further.

### 6e. Swiping, the tally and the host's choice

```mermaid
sequenceDiagram
  participant M as Member browser
  participant SB as Supabase
  participant API as done-swiping route
  participant H as Host browser
  loop each card in buildMemberDeck
    M->>SB: insert swipes (on 23505: update value)
    SB->>SB: veto trigger spends vetoes_left or rejects
  end
  M->>API: POST done-swiping with the batch (deck finished and its cards loaded)
  API->>SB: rpc mark_done_swiping: lock session where swiping and batch = N, flip the flag, count who is left
  alt not the current batch
    API-->>M: stale, nothing written
  else someone still swiping
    API-->>M: everyoneDone false
  else nobody left (whoever flipped last)
    API->>SB: read members, dealt places, all swipes
    API->>API: tally and nextStep (lib/voting.ts)
    alt deal-more
      API->>API: dealBatch from swiping, may call Google (see 6d), one commit_deal
    else winner, finalists, or nothing left
      API->>SB: rpc commit_batch_result where swiping and batch = N: status and results together
    end
  end
  SB-->>H: RT: sessions event, router.refresh
  H->>API: POST final-round, go-with-it, deal, or widen
```

Sources: `swipe-screen.tsx:73-181`, `swipes.ts:25-43`, `app/api/sessions/[id]/done-swiping/route.ts:16-72`, `lib/finish-batch.ts:64-123`, `deciding-view.tsx:72-133`. Nothing is written before the commit, so a failure leaves the session swiping on batch N and the same call can be repeated. The phone does that itself: `use-done-swiping.ts` retries twice through `lib/retry.ts`, then the done screen shows an inline error with Try again. The host's End picking (`end-swiping/route.ts`, `endSwiping` in `lib/finish-batch.ts`) also names its batch and does nothing for an old one; it runs the same `finishBatch` with `endForAll`, which marks every member done inside the result commit. Guests in `deciding` see "Waiting for the host" and the finalist names with no counts.

### 6f. Final round to winner

```mermaid
sequenceDiagram
  participant M as Member browser
  participant API as ballot route
  participant SB as Supabase
  participant H as Host browser
  M->>API: POST /api/sessions/id/ballot (pick, ordering or votes)
  API->>SB: read session, membership, results.finalists
  API->>API: validateBallot (lib/voting.ts)
  API->>SB: upsert ballots, set done_ranking
  API->>SB: count members not done ranking
  alt last ballot
    API->>SB: read members, dealt places with ratings, swipes, ballots
    API->>API: tally, score, pickWinner
    API->>SB: rpc commit_ranking (one transaction): claim ranking to done, write order, scores, winner, runner-up
  end
  opt host gives up waiting
    H->>API: POST end-ranking (needs at least 1 ballot)
  end
  SB-->>M: RT: sessions event, router.refresh to WinnerView
```

Sources: `app/api/sessions/[id]/ballot/route.ts:36-93`, `end-ranking/route.ts:12-42`, `lib/finish-ranking.ts:51-78`, `ranking-view.tsx:85-135`, `winner-view.tsx`.

## 7. Voting logic

`lib/voting.ts` is pure: no I/O, called only by `lib/finish-batch.ts`, `lib/finish-ranking.ts` and the ballot route.

| Function | Rule | Lines |
| --- | --- | --- |
| `tally(memberIds, placeIds, swipes)` | Counts each current member's latest swipe on each dealt place; missing swipes count as no. Any veto removes a place. `unanimous` = yes from every member. Finalists = yes from at least half; if fewer than 2 qualify, at least one yes. Top 5 by yes count, ties in dealt order | `44-78` |
| `nextStep(tally)` | 1 unanimous → `winner`; several → `final-round` (top 5 of them); ≥2 finalists → `host-choice`; 1 → `confirm-one`; 0 → `deal-more` | `97-103` |
| `validateBallot(ballot, method, finalists)` | Plurality: pick is a finalist. Borda: every finalist exactly once. Quadratic: whole numbers ≥ 0, only finalists, Σv² ≤ 9, at least one vote | `109-147` |
| `score(method, ballots, finalists)` | Plurality 1 point; Borda k−1 … 0; quadratic: votes are points. Invalid ballots are skipped | `157-173` |
| `pickWinner(scores, yes, ratings, sessionId)` | Sort by score, then yes count, then rating (missing loses), then an FNV-1a coin of `sessionId:placeId`, then place id | `181-204`, coin `226-234` |

The tally runs over **every dealt card so far**, not just the latest batch (`finish-store.ts:14-24` lists all rows with a batch). Finalists from an earlier batch therefore come back in later tallies.

A small-batch rule sits outside `lib/voting.ts`. When `batch_size < 5`, a `confirm-one` or a `host-choice` with fewer than 3 finalists deals the next batch instead, if there is one (`lib/finish-batch.ts:40-41,77-85`).

### Worked example

Three members (Ana, Ben, Cy), four dealt places P, Q, R, S, Borda session. This was run against the real module.

| | P | Q | R | S |
| --- | --- | --- | --- | --- |
| Ana | yes | yes | no | yes |
| Ben | yes | no | yes | yes |
| Cy | no | yes | yes | **veto** |
| yes count | 2 | 2 | 2 | 2 |

1. **`tally`** → `yesCounts {P:2, Q:2, R:2, S:2}`. S is vetoed. Nothing is unanimous. The bar is `yes × 2 ≥ 3`, so 2 yeses qualify P, Q and R. The tie keeps dealt order: `finalists [P, Q, R]`.
2. **`nextStep`** → `{kind: "host-choice", finalists: [P, Q, R]}`. `finishBatch` stores the finalists in `results` and the session stays in `deciding`. The host taps Go to final round and the status becomes `ranking`.
3. **Ballots.** Ana `[P, Q, R]`, Ben `[R, P, Q]`, Cy `[Q, R, P]`. `validateBallot` returns `null` (valid) for all three.
4. **`score`** (k = 3, so 2/1/0 points) → P 2+1+0 = 3, Q 1+0+2 = 3, R 0+2+1 = 3. This is a perfect cycle.
5. **`pickWinner`** with ratings P 4.4, Q 4.7, R 4.6: scores tie and yes counts tie (2 each), so rating decides → `[Q, R, P]`. `finishRanking` writes winner Q, runner-up R, `finalists [Q, R, P]` and `scores`, then claims `ranking → done`. If all three ratings were equal, the session-seeded coin would decide; for one test session id it gave `[P, Q, R]`. The coin is deterministic, so re-running gives the same answer.

If Cy had said yes to Q, Q would have 3 of 3 and no veto. `nextStep` would return `winner: Q`, and `finishBatch` would write the result and go straight to `done` with runner-up P (the best other finalist) (`finish-batch.ts:95-100`).

## 8. Google API cost

Every call goes through `lib/places/google.ts`, which sets an explicit field mask (`:117`), an 8 s timeout and `cache: "no-store"` (`:118-124`), and counts itself in the request's `CallLog`. Each route logs `[places] METHOD path: N Google calls (...)` in a `finally` block (`lib/places/calls.ts:23-35`). The masks are in `lib/places/fields.ts`. Billing tiers are taken from the spec (`docs/SPEC.md:202-213`) and Google's SKU pages. The code cannot prove them, so treat this column as the spec's claim.

| Flow | Calls | Mask / tier | Where repeats are avoided |
| --- | --- | --- | --- |
| Typed starting area (Create, Join) | 1 Autocomplete per debounced keystroke + 1 Place Details | Autocomplete mask (`fields.ts:86-91`); details `location,formattedAddress` = Essentials (`fields.ts:76`) | One session token per typing session, ended by the details call (`area-field.tsx:105-131`). 250 ms debounce, 2+ characters. "Use my location" makes no call |
| Lobby add bar | Autocomplete per keystroke | Autocomplete | Same token reused through the add (`explore.tsx:161-164,260`). Billed per request when the session ends in a Text Search instead (`docs/SPEC.md:301`) |
| Add a new spot | 1 Place Details + 1 Photo | `DETAILS_FIELD_MASK` = all `PLACE_FIELDS`, Enterprise + Atmosphere (`fields.ts:9-61`) | A place already in the session costs 0 calls (`lib/adds.ts:74-78`). The photo is resolved once and its URI stored on the row (`adds.ts:91-106`). Cap of 40 new cards (`adds.ts:10,80`) |
| Remove an add | 0 | — | Logged as 0 calls (`add/[placeId]/route.ts:43`) |
| Explore search / Search this area | 1 Text Search | `SEARCH_FIELD_MASK`, Enterprise + Atmosphere | Results carry no photo (`search/route.ts:77-81`). Only one search runs at a time (`explore.tsx:205`) |
| Start / deal / widen / auto deal-more | 0 if the pool covers the batch; otherwise 1 Text Search page, at most 1 extra page per deal, then Nearby per sub-circle (up to 7 in total) | Text and Nearby masks, Enterprise + Atmosphere (`fields.ts:64-70`) | Unused results kept as pool rows (`deal.ts:229,261-272`). Page token and body stored for byte-for-byte paging (`deck.ts:251-265`). Photos only for dealt cards, never for the pool (`deal.ts:232-248`). Google runs before the commit, so a lost race never writes twice, though both racers may have paid for the search. `adds_only` never searches (`deck.ts:46`) |
| Details sheet gallery | First open per place per session: up to 3 photos (4 for an undealt explore result); maybe 1 Place Details for photo names | Details `id,photos` = IDs Only, free (`fields.ts:83`, `photos/route.ts:43-44`) | Photo names are stored with the card (`details.photos`), so usually no details call is needed. The result is kept in `place_photos` and later opens by anyone cost 0 (`lib/gallery.ts:62-63,106-108`). The browser also caches per place (`use-gallery.ts:10-25`) |
| Swipe, tally, ballot, winner | 0 (unless the tally auto-deals) | — | Card data, hours, reviews and summary come with the original search or details call (`toPlaceDetails`, `lib/places/place.ts:292`) |
| Maps JS | 1 map load per mounted map | Maps JavaScript API, browser key | The swipe strip mounts one map and pans it per card (`map-strip.tsx:54-61`) |

## 9. Design decisions

| Decision | Alternatives | Why | Tradeoff |
| --- | --- | --- | --- |
| **Anonymous auth** (`lib/supabase/browser.ts:23-47`) | Magic link or OAuth; no auth with a client-side id | Friends join in seconds, and RLS still gets a real `auth.uid()` | Clearing cookies or a "fresh" sign-in retry creates a new user and loses memberships (`browser.ts:17-21`). There are no saved groups |
| **RLS hides vote counts** (swipes, adds, ballots readable only by their owner) | Hide them in the UI; read through server routes only | The database enforces secrecy even against a hand-written client. The server tallies with the secret key | Every tally runs server-side. Some indirect signals remain (see 10) |
| **Server-only Google keys** (`google.ts:1,107-109`) | Places JS in the browser with a referrer-restricted key | Field masks, caching rules, quotas and cost logging live in one place, and the key can't be lifted | Every lookup is a server round-trip. The Maps JS key is still public, but it is restricted |
| **Insert then update, never upsert from the browser** (`swipes.ts:25-43`) | `upsert` | PostgREST upsert writes every payload column, including key columns the grant doesn't allow on update, so it fails or overreaches. Insert-then-update fits the column-limited grants | Two round-trips when re-voting a card. (Server code does upsert with the secret key: `ballot/route.ts:69-71`, `deal-store.ts:72,90`, `finish-store.ts:54`) |
| **`join_session` RPC** (`session_flow.sql:48-120`) | Let clients insert `members`; a join route with the secret key | A non-member can't read `sessions` by code, so the function resolves the code, locks the row (cap and color race) and returns only id and status | Logic lives in SQL, tested only by `rls-check`. The Join preview needs a secret-key read on the server (`session-gate.tsx:141-160`) |
| **Conditional status updates, each inside one SQL function with its writes** (`transition_commits.sql`; `deal-store.ts`, `finish-store.ts`, `rank-store.ts`) | A claim followed by separate Data API writes (the first version, which could stop halfway); advisory locks; a queue | Stateless route handlers on Vercel with no shared lock. `update ... where status = X and batch = N` is atomic and cheap, and a function call is one transaction, so the claim and what depends on it land together or not at all | The write half of each transition lives in SQL, checked only by `rls-check`. Two callers racing may both do the reads and the Google calls before one of them loses |
| **Resolve each photo once per card** (`deal.ts:232-248`, `adds.ts:91-99`) | Proxy `/photo?name=` per viewer; resolve photos for the whole pool | One billed photo per card however many phones load it. Pool cards cost nothing until dealt | Stored `photoUri`s are Google-hosted URLs that may expire over a long-lived session |
| **Adds before suggestions** (`deck.ts:39-48,307-318`) | Interleave; rank by predicted appeal | Adds are what the group actually wants. Round-robin by member stops one person's list from flooding a batch | Suggestions in a batch always come after adds, so they get fewer fresh-attention yeses. Per-member shuffles only reduce order bias within each group |
| **Lock the voting method (and batch size, mix) at Start** (`[id]/route.ts:67-81`) | Choose the method after seeing finalists | The host can't pick the rule that favors their spot once the finalists are known | Can't switch to a better-fitting method mid-session |
| **Google Map only** (`map-strip.tsx`, `explore-map.tsx`) | Mapbox or MapLibre | Places results shown on a map must be on a Google Map (`docs/SPEC.md:85`) | A Map ID and the Maps JS cost |
| **Rules behind injected ports** (`DealStore`, `FinishStore`, `AddStore`, `GalleryStore`, `PlacesPort`) | Supabase and fetch calls inline in routes | `lib/*.test.ts` deal whole batches and finish rounds against fakes; routes stay thin | The real `lib/supabase/*-store.ts` adapters are untested |
| **Realtime as a "something changed" signal** (`use-session-live.ts:58-116`) | Apply `postgres_changes` payloads | Delete events skip RLS and carry only keys, so payloads can't be trusted. Refetching through RLS is always correct | One extra query per event |
| **A pool of unused suggestions** (`deal.ts:180-183,229`) | Search per batch; keep results in memory | Text Search returns 20 and a batch usually needs fewer; keeping the rest saves searches | Pool rows are readable by members before they are dealt |
| **Store the Text Search body and page token** (`deck.ts:249-265`) | Re-derive the body each time | Google requires paged requests to match the first byte-for-byte except the token | Changing filters means resetting the search (`widen/route.ts:40`) |
| **Separate `deciding` status** (`add_deciding_status.sql`) | Compute the host's choice on the fly | Gives the host a stable screen with the finalists stored | One more status for every screen and route to handle. The tally no longer passes through it: an instant winner, a straight-to-ranking result and the automatic next batch all leave `swiping` directly |
| **Session-seeded tie-break and per-member seeded shuffle** (`voting.ts:226-234`, `deck.ts:272-318`) | `Math.random()` | Reproducible results; a reload keeps the same deck order | Predictable to anyone who knows the ids |
| **Location rounded to about 100 m** (`session_flow.sql:114-115`, `sessions/route.ts:31-34,79-80`) | Exact coordinates | Privacy; precise enough for "0.7 mi from you" | Slightly off distances |
| **Explore results not stored until added** (`search/route.ts:77-81`) | Persist every search result | Avoids storing Places content nobody chose | An unadded result's first gallery open costs 4 photos |

## 10. Known gaps and risks

Items marked "by inspection" were found by reading the code and have not been reproduced.

### Spec and doc drift

| Issue | Where |
| --- | --- |
| A late joiner can swipe and blocks "everyone done". The spec says members who join after Start "can watch but don't vote this round". `join_session` refuses only `done` and full sessions, and the gate shows Join for every other status. The late joiner also counts in `tally`'s member total, which raises the half-of-members bar and makes a unanimous yes impossible | `session_flow.sql:93-100`, `session-gate.tsx:148-175`, `lib/voting.ts:69-75`; spec `docs/SPEC.md:154` |
| No swipe-up veto (the spec says "right, left, or up"); the card drags on `x` only | `swipe/swipe-card.tsx:61`; spec `:25` |
| Tapping the map strip does nothing (the spec says it opens a full-screen map) | `swipe/map-strip.tsx`; spec `:86` |
| The spec's lifecycle diagram has a "Tally" state; the code uses `deciding` for it | `docs/SPEC.md:118-132` vs `lib/finish-batch.ts` |
| Start and deal may make up to 2 Text Search pages plus Nearby calls; the spec's routes table says "one Text Search call" | `lib/deal.ts:204-221`; spec `:106` |
| Stale wording: "20 more" in `voting.ts` comments and the deciding migration (now the batch size); "Phase 6 part 1 … part 2" in the spec and comments; the `/new` route row lists only four filters | `lib/voting.ts:85-88`, `add_deciding_status.sql:3`, `explore/page.tsx:6`, `lobby.tsx:279`; spec `:64,74,326` |
| CLAUDE.md is out of date: it says there is no `test` script or `vitest.config.mts` (both exist), describes `rls:check` as two users checking swipes (it uses three and checks far more), and says both area routes use `AREA_FIELD_MASK` (only `[placeId]` does) | `package.json`, `vitest.config.mts`, `scripts/rls-check.mts`, `app/api/places/area/route.ts` |
| "Run it again" on the result screen is a "Start a new dinner" link to `/new` | `winner/winner-view.tsx:192-197`; spec `:30` |

### Secrecy

| Issue | Where |
| --- | --- |
| Before `done`, `results.finalists` is readable and is ordered most-yeses-first. The Deciding list and Borda's starting order show that order, so relative yes ranking leaks (not counts). CLAUDE.md says nothing readable before the result may reveal yes counts | `lib/voting.ts:73-77`, `initial_schema.sql:205-207`, `ranking-view.tsx:79` |
| `restaurants.source` and undealt pool rows are readable by members, so a client can tell an add from a suggestion and see upcoming cards (the spec says cards look the same either way) | `initial_schema.sql:172-174`, `rls-check.mts:664-668` |

### Races and partial failures (by inspection)

| Issue | Where |
| --- | --- |
| Swipes have no status or dealt-card check: a member can write swipes on undealt rows (they count once dealt) or change swipes during `ranking`, which feeds the yes-count tie-break | `initial_schema.sql:181-188`, `lib/finish-ranking.ts:62` |
| The add cap can overshoot (two adds at 39 → 41); an add racing Start lands undealt and goes into a later batch. Both are documented as accepted | `lib/adds.ts:63-65` |

### Fragile client code

| Issue | Where |
| --- | --- |
| If the last member's `done-swiping` fails all three tries and they close the tab without tapping Try again, the others wait on "Everyone's done" or on that member. A reload by any member whose row is already done restarts the tally only when every row is done; otherwise the host's End picking is the way out. Nothing tells the host that | `swipe/use-done-swiping.ts`, `done-view.tsx` |
| `statusRef` is never updated after mount. It works today because each status renders a different component, except across a fast `swiping → deciding → swiping` auto-deal | `use-session-live.ts:56,65` |
| Any unknown status falls through to `WinnerView`, which has no live subscription | `session-gate.tsx:122-135` |
| `deciding-view` treats "no finalists" as exhausted, which also covers a missing `results` row. No transition leaves `deciding` without one any more (the status and the row are one commit), so this only matters for a row removed by hand | `deciding/deciding-view.tsx:72` |
| `centerFromDevice` is decided by comparing the label to the string "Your location" | `create-form.tsx:46,139` |
| Explore ignores a search requested while another is running (filters Apply, Search this area) | `explore.tsx:205` |
| Nothing deletes old sessions, so Places content (including reviews) is kept indefinitely, against the spec's own storage note | spec `:235,343`; no cleanup code exists |

### Untested paths

- No tests for any route handler, any `lib/supabase/*-store.ts` adapter, `lib/session-filters.ts`, `lib/restaurants.ts`, `lib/join-code.ts`, or any React component. `vitest.config.mts` only includes `lib/**/*.test.ts`.
- The SQL (RLS, the veto trigger, `join_session`, the ready reset, the transition commit functions, `mark_done_swiping`) is checked only by `scripts/rls-check.mts`. It runs by hand against the shared dev project, not in CI.
- No end-to-end test of a full session. Concurrency claims rest on the conditional updates above.
- There are no TODO or FIXME comments in the code.

## 11. Glossary

| Term | Meaning |
| --- | --- |
| **Session** | One group decision: a `sessions` row with a 6-character `code` |
| **Host** | The member who created the session (`sessions.host_id`); the only one who can change settings, start, end swiping, deal, widen or decide |
| **Add** | A spot a member chose in the lobby: a `restaurants` row with `source = 'member'` plus an `adds` row per member who added it. Counts as that member's yes and is left out of their own deck |
| **Suggestion** | A spot from a Google search: `source = 'suggested'` |
| **Pool** | Suggestions found but not yet dealt (`batch` null), dealt oldest first |
| **Batch** | One deal of `batch_size` cards (5, 10, 15 or 20); `restaurants.batch` is the batch number and `sessions.batch` the count so far |
| **Mix** | `deck_mix`: the adds' share of a batch (100, 75, 50 or 25 percent) |
| **Deck** | One member's cards for the current batch: adds then suggestions, each shuffled with a seed from `userId:batch`, minus their own adds (`buildMemberDeck`) |
| **Veto** | A swipe that removes a place from finalists and from unanimous; 2 per member per session, enforced by a trigger |
| **Unanimous** | Yes from every current member and no veto; one wins outright, several go straight to the final round |
| **Finalist** | Up to 5 non-vetoed places with yes from at least half the members (or at least one yes if fewer than 2 qualify), stored in `results.finalists` |
| **Deciding** | The status after a tally where the host chooses what happens next |
| **Final round / ranking** | Status `ranking`: each member submits one ballot in the session's method |
| **Ballot** | `{pick}` (plurality), `{ordering}` (Borda), or `{votes}` (quadratic, Σv² ≤ 9) |
| **Exhausted** | Deciding with no finalists and nothing left to deal; Widen is the way out |
| **Gallery** | The details sheet's up to 4 photos, kept per place per session in `place_photos` |
