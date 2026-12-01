# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Chews, a mobile-first group restaurant picker: a host creates a session with filters, friends join from a link with no account, everyone swipes yes/no/veto on the group's adds and Google Places suggestions dealt in batches (the host's batch size, 10 by default), and a server-side voting rule (approval + Borda over the top 5) picks the winner. Scope is Boston/Cambridge/Somerville.

`docs/SPEC.md` is the source of truth for product behavior, routes, data model, voting rules, edge cases, Places API usage, and the phased build plan. Read it before implementing a feature, and keep it updated when a decision changes (it has an "Open decisions" checklist).

## Commands

```bash
npm run dev        # next dev (Turbopack). Writes PID/port to .next/dev/lock; reuse a running server
npm run build      # next build (Turbopack). Also validates Cache Components prerendering
npm run lint       # plain `eslint` (next lint was removed in Next 16; flat config in eslint.config.mjs)
npx tsc --noEmit   # typecheck
npx next typegen   # regenerate route types (PageProps / LayoutProps / RouteContext helpers)
npm run rls:check  # two anonymous users prove swipe isolation against the dev project (needs .env.local)
```

Tests (Vitest is installed; there is no `test` script or `vitest.config.mts` yet, add both when `lib/voting.ts` lands):

```bash
npx vitest run                       # all tests once
npx vitest run lib/voting.test.ts    # one file
npx vitest run -t "borda"            # tests matching a name
npx vitest                           # watch mode
```

Voting tests are pure-function unit tests, so a `node` environment is enough; only add `jsdom` + `@vitejs/plugin-react` if component tests are added. Vitest cannot test async Server Components.

## Next.js 16 rules that bite here

This is Next 16.4 with `cacheComponents: true` and `partialPrefetching: true` in `next.config.ts`. Before touching framework APIs, read the matching guide under `node_modules/next/dist/docs/01-app/` (see `AGENTS.md`). The points that matter most for this codebase:

- **Request APIs are async only.** `params`, `searchParams`, `cookies()`, `headers()` must be awaited. Use the generated helpers: `PageProps<'/s/[code]'>`, `LayoutProps<'/'>`, `RouteContext<'/api/sessions/[id]/start'>` (globally available after `next dev`/`next typegen`).
- **Cache Components is on.** Any uncached read (Supabase query, `cookies()`, `fetch`) in a page or layout must sit inside `<Suspense>` or be wrapped in `'use cache'` + `cacheLife()`, or the build fails with a blocking-route error. Put the async data read as deep in the tree as possible. Reading the Supabase auth cookie is a request-time read, so authenticated UI streams behind Suspense; see `02-guides/authentication-with-cache-components.md`.
- **Route handlers:** `GET` handlers follow the same prerender model as pages. `POST` handlers (all of this app's `/api/sessions/...` routes) are never cached. `'use cache'` cannot go directly in a route handler body.
- **`proxy.ts` replaces `middleware.ts`** (export `proxy`, Node runtime only). The repo-root `proxy.ts` refreshes the Supabase session cookies on every page request; add any new proxy logic there rather than a second file.
- **Tailwind v4** is wired through the `@tailwindcss/turbopack` loader rule in `next.config.ts`; `app/globals.css` uses `@import "tailwindcss"` and `@theme inline`. There is no `tailwind.config.*`.
- `AGENTS.md` contains a block managed by `next dev`; commit it as-is rather than deleting it.

## Architecture

### Trust boundary

Two paths to data, and which one a piece of logic uses is the main design decision:

- **Browser → Supabase directly** (publishable key, anonymous sign-in, RLS): auth, reading the session/members/restaurants (plus the member's own adds and ballot), writing the member's own swipes, and Realtime subscriptions for lobby presence, the add list, and status changes. Joining is the `join_session` RPC (security definer, in `public` so it is callable); clients never insert `members` rows.
- **Browser → Next.js route handler → Supabase (secret key) / Google Places:** anything that needs a secret or decides an outcome. Creating sessions, dealing batches, tallying, computing winners. These live under `app/api/sessions/...` (see the server-routes table in the spec).

RLS is what keeps vote tallies hidden, not the UI: members can only read their own `swipes`, `adds`, and `ballots` rows. The server reads all of them with `SUPABASE_SECRET_KEY` when it deals and tallies. Don't add client-side reads that would leak counts or who added what. The veto cap is a trigger on `swipes` that decrements `members.vetoes_left` and rejects the veto at zero, so the UI only needs to read `vetoes_left`.

Supabase clients live in `lib/supabase/`: `browser.ts` for client components (`ensureSignedIn()` reuses an existing anonymous session before creating one), `server.ts` for server components and route handlers (acts as the visitor through cookies, so callers sit behind `<Suspense>`), and `admin.ts` for the secret key (server only). A server component that uses either server client must `await connection()` first: the auth client checks token expiry with `Date.now()`, which Cache Components refuses to prerender.

### Layout and desktop

Mobile is the design; from 1024px (Tailwind's `lg`) every screen takes the desktop layout in docs/SPEC.md "Desktop layout" from the pieces in `components/layout/`, so don't hand-roll widths in a screen:

- `AppShell` (used once, in `app/layout.tsx`): a 430px column below `lg`, full width above.
- `FlowScreen` (+ `ScreenFooter`): Create, Join, Done, Final round, Winner, edge states, placeholders. Renders the brand header (desktop only) and a centered 480px column; `footer` is sticky at the bottom on phones and inline at the end of the column on desktop. `as="form"` when the screen is one form.
- `WideScreen` + `TwoColumn`: Welcome (`variant="hero"`), Lobby and Swipe (`variant="panel"`, sticky right column). On phones the columns are `display: contents`, so children sit in the single column in source order; write the JSX in phone order and let `lg:` classes move things.
- `Brand` / `BrandHeader`: the Chews lockup at its two sizes: the c mark (inline SVG from `public/brand/chews-mark.svg`) on a tomato tile, plus "chews" as text in the display face. The only brand mark; don't put another icon in a header.
- Display face: Caprasimo is loaded in `app/layout.tsx` as `--font-display` and applied with the `font-display` utility (`app/globals.css`), always with `font-normal` (it has one weight). Only the wordmark and fixed-copy page headlines use it (Welcome, "Dinner decided", screen titles). Session names, restaurant names, sheet and section titles, buttons, forms and body text stay Manrope.
- Color tokens live in `app/globals.css`. `butter` and `butter-soft` are for brand moments (the Welcome hero), never a UI control; tomato `accent` is the one UI accent.
- `app/welcome-hero.tsx` is the Welcome card-stack illustration (one `role="img"` with a text alternative). Its photo is `public/brand/hero-card.jpg`, a licensed file credited in `docs/brand/README.md`; never a Google Places photo, since those can't be stored.
- `components/ui/sheet.tsx`: a bottom sheet on phones, a centered dialog from `lg` (`size="narrow"` 520px for filters and the voting method, `"wide"` 960px for details). `useIsDesktop()` in `components/layout/use-desktop.ts` is the matching media query for client logic.

Phone-only and desktop-only elements (the lobby's avatar stack vs. its "Who's here" list, "Invite" vs. "Invite friends") are rendered once with `lg:hidden` / `hidden lg:flex`, not duplicated components.

Toasts come from `useToast()` in `components/ui/toast.tsx` (one portal layer mounted in `app/layout.tsx`), never from a screen's own `fixed` element: the layer sits above the tallest pinned bottom bar, which `ScreenFooter` reports on its own and other pinned bars report with `useBottomBar` / `BottomBar` from `components/layout/bottom-bar.tsx`.

### Session state machine

`sessions.status` drives everything: `lobby → swiping → deciding → ranking → done`. When everyone finishes a batch (`done-swiping`'s everyone-done branch, or the host's `end-swiping`), `lib/finish-batch.ts` tallies every dealt card with `lib/voting.ts` first, writing nothing, and then makes one commit conditional on the session still swiping on that batch: one unanimous yes writes `results` and goes to `done`, several go to `ranking`, finalists go to `deciding` for the host (`final-round`, `go-with-it`, or `deal` back to `swiping`), and none deals the next batch straight from `swiping`. A failure anywhere before that commit leaves the session swiping on the same batch, so the retry is the same call. With `batch_size` under 5, one or two finalists also deal the next batch (`SMALL_BATCH` in `lib/finish-batch.ts`; the rule is about dealing, so it is not in `lib/voting.ts`) (an exhausted area goes to `deciding` with no finalists, where `widen` is the way out). `ranking → done` once everyone has ranked: `ballot` validates with `validateBallot`, stores the ballot, and when the last member is done `lib/finish-ranking.ts` scores the ballots, orders with `pickWinner` (yeses from a fresh tally, ratings, the session-seeded coin), and writes `results` (finalists in final order, winner, runner-up, scores) in the same commit that claims `ranking → done`; the host's `end-ranking` does the same with the ballots in so far. Screens: `app/s/[code]/ranking/ranking-view.tsx` (one view, three methods; Motion `Reorder` for Borda) and `app/s/[code]/winner/winner-view.tsx`.

### Transition commits

A status change and the writes it depends on are one SQL function call, so they commit together or not at all: `commit_deal` (start, deal, widen, the automatic next batch), `commit_batch_result` (a batch's result), `commit_go_with_it`, `commit_ranking` (`supabase/migrations/20261201045304_transition_commits.sql`; docs/SPEC.md "Transition commits"). TypeScript decides what to write (Google calls, the split, the tally, the scores) and reads everything first; the function does the conditional claim on status and batch, returns `false` if it lost, and otherwise writes the rest in the same transaction. The stores call them with `admin.rpc` (`commitDeal`, `commitResult`, `goWithIt`, `commitRanking`), and only `service_role` can execute them. `widen` passes its new filters to `commitDeal` (`saveFilters` on `dealBatch`); only when the wider search finds nothing to deal are they saved alone, with one conditional update. Never add a write that follows a claim as a separate call: put it in the function. A new transition gets its own function with the same revoke/grant lines, and `scripts/rls-check.mts` gets a check that members can't execute it. `mark_done_swiping` (`20261201050648_mark_done_swiping.sql`) follows the same pattern for the member's done flag: it locks the session row, so the batch check, the flip and the count can't interleave with a deal or with another member finishing.

### Batch dealing (Google Places)

Each batch is `sessions.batch_size` cards (5, 10, 15 or 20 from the lobby), split by `sessions.deck_mix`: `splitBatch` in `lib/deck.ts` gives the adds 100/75/50/25 percent (rounded, round-robin by member) and suggestions the rest, each pool filling in when the other runs out (`adds_only` never takes a suggestion). Search results a batch doesn't use stay as `restaurants` rows with `source = 'suggested'` and `batch` null (the pool); a deal takes from the pool first and calls Google only when it is short, and a photo is resolved only when a card is dealt. A member whose batch is all their own adds is marked done (`nothingToSwipe`), never the whole group. A search is one Places API (New) Text Search page of up to 20. The session row stores the original Text Search body and the latest `page_token` because Google requires every paged request to match the first one byte-for-byte except the token (`search_body` is `{ body, nearbyNext }`, read and written by `lib/deck.ts`). Once the pages run out, `deal` switches to Nearby Search over seven sub-circles and dedupes by `place_id`. Text Search treats the radius as a hint, so filter by distance before dealing. Resolve each photo once server-side with `skipHttpRedirect=true` and store the `photoUri` on the restaurant row; never proxy photos per client. The field mask in the spec is cost-tiered; adding a field can move every search to a pricier SKU. The rules are pure functions in `lib/deck.ts` (round-robin adds, suggestion filtering, automatic yes, sub-circles, the search body) and the orchestration is `lib/deal.ts` over an injected `DealStore` (`lib/supabase/deal-store.ts`) and Google port, so `lib/deal.test.ts` deals whole batches against fakes; the start and deal routes only read the session, check the host, and call `dealBatch`. `dealBatch` reads and calls Google first and writes once, through `commitDeal`, so a failed Google call or a lost claim writes nothing. Filters: `textSearchBody` in `lib/deck.ts` sends Google what it can apply itself (one cuisine as `includedType`, `priceLevels` for a narrowed range, `minRating`, `openNow`); everything else is judged after the search by `lib/places/attributes.ts` (match / unknown / no per place: drop only confirmed misses, confirmed matches first, Google's order within each group), which also runs on Nearby results, where Google applies nothing. A batch left short by that judging fetches one extra Text Search page per deal, never a third.

### Places and adds

`lib/places/google.ts` is the only module that calls Google: it takes the request's `CallLog` (`lib/places/calls.ts`), sets the key, an explicit field mask from `lib/places/fields.ts`, and a timeout on every call, and each route logs `[places] <METHOD> <path>: N Google calls (...)` in a `finally`, including 0-call cases. `lib/places/place.ts` is pure: the Google place shape, `toRestaurantData`, the `PlacesPort` the add rules depend on, and `searchArea` (session center → viewer → Boston). `lib/adds.ts` holds the add/remove rules (lobby only, 40-card cap, duplicates, joining another member's spot without a Google call) over an injected `AddStore` + `PlacesPort`, so `lib/adds.test.ts` runs them with an in-memory store and `vi.fn()` Google; `lib/supabase/add-store.ts` is the real store. Routes prove membership with one RLS read of the session (`lib/supabase/visitor.ts`) before touching the secret key; the two starting-area routes under `app/api/places/area/` need only a signed-in visitor and use the Essentials-only `AREA_FIELD_MASK`. `components/ui/area-field.tsx` is the shared typed-area field (Create and Join). `components/filters/filters-form.tsx` is the one filters editor (sections: meal, cuisine, price, distance, rating, open now, dietary, good for, amenities, drinks), used by Create's "More preferences" (with `omit` for the two sliders Create keeps on the form) and the explore Filters sheet; the model, labels, `activeFilterCount`, `clearedFilters`, and the query-string form for the search route live in `lib/session-filters.ts`, and the cuisine list (Google `*_restaurant` types with labels) in `lib/places/cuisines.ts`. `adds` is not in the Realtime publication, so a screen refetches restaurants itself after its own add or remove.

### Explore results sheet

On phones the Explore results are a bottom sheet with three snap points (collapsed 120px, half 344px, full about 90% of the screen, leaving a strip of map with Google's logo under the search bar). `app/s/[code]/explore/use-snap-sheet.ts` owns it: the height is the `--sheet-h` custom property on the sheet, written directly during a drag and animated by a CSS height transition on release (`motion-reduce:transition-none`); `releasePoint` in `lib/snap-points.ts` (tested) picks the landing point (nearest, or the next one on a flick). The header drags it, the handle button cycles it, and at full height a pull down from the top of the list moves the sheet instead of scrolling. `settled` is the point the sheet last came to rest at: the map's bottom edge and the toast offset follow that, so the map resizes once per snap, never during a drag. Desktop ignores all of it (`lg:` classes win) and keeps the side panel.

### Details sheet

`app/s/[code]/explore/details-sheet.tsx` is the one sheet for swipe, Explore and the winner (with `details-gallery.tsx`, `details-hours.tsx`, `details-reviews.tsx` beside it). Everything on it except the gallery comes with the card: `toPlaceDetails` in `lib/places/place.ts` maps the same Google result into `data.details` (summary, price range, week hours, address, phone, confirmed-true attributes, 3 reviews, 4 photo names), and `readRestaurantData` reads it back leniently, so cards dealt before a field existed still render. The gallery is the only part that costs a call: `use-gallery.ts` posts to `/api/sessions/[id]/photos` when a sheet opens, and `lib/gallery.ts` (rules over an injected `GalleryStore` and Google port, tested in `lib/gallery.test.ts`) resolves photos 2 to 4 once per place per session and keeps them in `place_photos` (server only, `lib/supabase/gallery-store.ts`). Photo names never come from the browser: a place without stored names gets them from Place Details with `PHOTOS_FIELD_MASK` (`id,photos`, the free IDs Only tier). Google's summary text and its `disclosureText` are shown unchanged; don't trim, reword or restyle them into something else. Distance lines come from `distanceLabel(viewer, meetingArea, location)` in `lib/restaurants.ts`: "from you" only when the member has a location of their own, otherwise "from the meeting area". Create stores the host's location only when the center is their device's position (`centerFromDevice`).

### Swipe screen

`app/s/[code]/swipe/`: `swipe-screen.tsx` owns the state (deck from `buildMemberDeck` in `lib/deck.ts`, the member's swipes, the leaving card, vetoes left with an optimistic override until the members row catches up), `swipe-card.tsx` is the Motion drag card (horizontal swipe or flick votes, under 8px is a tap that opens details), `vote-buttons.tsx`, `map-strip.tsx` (one map, `gestureHandling="none"`, pans per card), `swipes.ts` (insert then update on conflict; the trigger's check_violation means no vetoes left), and `done-view.tsx` (done and waiting: live group progress from the members rows, the host's End picking, and the "Everyone's done" placeholder until the tally lands). Finishing a deck posts `done-swiping` once per batch (`use-done-swiping.ts`): only once the batch's cards are loaded (the next batch is dealt without a status change, so an empty deck can mean "not refetched yet"), with the batch number in the body, retried twice through `lib/retry.ts`, then surfaced on the done screen as an inline error with Try again (`sendError` on `DoneView`). Both `done-swiping` and `end-swiping` take `{ batch }` and do nothing for a batch the session has left (`doneSwiping` / `endSwiping` in `lib/finish-batch.ts`); `end-swiping` marks everyone done inside the result commit, never before it. `map-markers.tsx` holds the marker components both maps share. Keyboard: Left/Right/V/Enter, ignored while typing.

### Voting

All of it is pure functions in `lib/voting.ts` (instant match, finalist selection, Borda, tie-break seeded by session id) with Vitest tests, called only from server routes. Write the tests first for this module.

### Maps

`@vis.gl/react-google-maps` with `AdvancedMarker` (requires `NEXT_PUBLIC_MAP_ID`). Mount the map once per session and pan it; `gestureHandling="none"` on the swipe-screen strip so horizontal drags reach the card. Google's Places terms require results to be shown on a Google Map, so don't swap in Mapbox/MapLibre.

## Environment variables

Defined in `.env.local` (gitignored). The browser-exposed ones are the `NEXT_PUBLIC_*` keys.

| Variable | Server-only |
| --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | no |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | no |
| `SUPABASE_SECRET_KEY` | yes |
| `GOOGLE_PLACES_API_KEY` | yes (never import into a client component) |
| `NEXT_PUBLIC_MAPS_KEY` | no (Maps JavaScript API, referrer-restricted) |
| `NEXT_PUBLIC_MAP_ID` | no |


# Project
Chews: a group restaurant picker. Friends join by link, swipe yes/no/veto on cards dealt in batches (the host picks 5, 10, 15 or 20), then rank finalists. docs/SPEC.md is the source of truth; read it before planning any phase.

# Stack
Next.js App Router, TypeScript, Tailwind, Supabase (Postgres, anonymous auth, Realtime), Motion, @vis.gl/react-google-maps, Vitest.

# Rules
- GOOGLE_PLACES_API_KEY and SUPABASE_SECRET_KEY are server-only. Never NEXT_PUBLIC_, never imported in client components.
- NEXT_PUBLIC_MAPS_KEY is the only Google key allowed in the browser.
- Every Places request sets an explicit X-Goog-FieldMask. Never "*".
- Places data is fetched per batch on the server and stored. Clients never call the Places API.
- lib/fixtures.ts is off (`USE_FIXTURES = false`): the lobby and explore screens read real `restaurants` rows and the member's own `adds`. It stays only for design checks of a full list.
- Realtime: subscribe to `postgres_changes` filtered by session and, on any event, refetch that table for the session through RLS (`app/s/[code]/use-session-live.ts`). Never apply the event payload: delete events bypass RLS and carry only keys. When `sessions.status` changes from the last row the hook saw (`statusRef`, kept in sync on every refetch), store the row, call `router.refresh()` once and let the server gate pick the view. The tally's automatic next batch changes `batch` but not `status`, so the swipe screen picks it up in place with no refresh.
- Every new table enables RLS and gets its policies plus explicit grants in the same migration, matching the "Members can read / write" columns in docs/SPEC.md. Grant to `authenticated` only (anonymous sign-ins use that role); grant nothing to `anon`. Also `grant all` to `service_role` explicitly: this project uses Supabase's locked-down default privileges, so new tables and functions give the API roles nothing until granted. Apply migrations with the Supabase MCP `apply_migration` tool, save the same SQL under `supabase/migrations/<version>_<name>.sql` using the version the MCP records, then regenerate `lib/database.types.ts` with `generate_typescript_types`.
- The lobby's ready check is `members.ready`, written by the member's own browser (the only lobby write that skips a route); batch size and mix go through `PATCH /api/sessions/[id]` and lock at Start. `components/ui/segmented.tsx` is the radio-group segmented control; the Mix control is the shared `Slider` with `edgeLabels`.
- Client writes to `members` and `swipes` are column-limited by grants; `adds` and `ballots` are read-only for clients and written only by server routes. Never upsert from the browser (PostgREST sets every payload column, including the key); insert, then update the allowed columns on conflict. Policy helpers go in the `private` schema (not exposed by the Data API) as security-definer functions with `set search_path = ''`.
- Voting logic lives in lib/voting.ts as pure functions with Vitest tests.
- Mobile first. Check layouts at 390px wide.
- Before calling a task done, run `npm run lint`, `npm run build`, and `npx vitest run --passWithNoTests`.
- After any UI change, run the dev server and check the screen with the Playwright MCP at 390×844 and 1280×800. Compare mobile to its image in docs/design/, and desktop to its -desktop image, or to 03-join-desktop.png for flow screens without one. Fix differences before calling the task done.
- lib/voting.ts is the only place voting rules live. Routes call tally, nextStep, validateBallot, score and pickWinner; never reimplement a rule in a route or in the UI. Don't change lib/voting.ts or lib/voting.test.ts without asking.
- Yes counts and scores stay server-side until the session is done. Nothing a member can read before the result may reveal them.