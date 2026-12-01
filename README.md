<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/brand/chews-lockup-dark.svg">
    <img src="public/brand/chews-lockup.svg" alt="Chews" height="56">
  </picture>
</p>

[![CI](https://github.com/DarrenA339/restaurant-picker/actions/workflows/ci.yml/badge.svg)](https://github.com/DarrenA339/restaurant-picker/actions/workflows/ci.yml)

Chews helps a group of friends decide where to eat in a few minutes. Everyone adds the spots they want, swipes yes, no or veto on a shared deck, and votes on the finalists.

**[Try the live demo](https://restaurant-picker-coral.vercel.app/)** · [Architecture](docs/ARCHITECTURE.md) · [Product spec](docs/SPEC.md)

<!-- Replace with a short GIF or 3 real screenshots of the app (not the design mockups): lobby, swiping, winner. -->
<!--
<p>
  <img src="docs/readme/lobby.png" alt="Lobby where friends add restaurants" width="250">
  <img src="docs/readme/swipe.png" alt="Swiping on a restaurant card" width="250">
  <img src="docs/readme/winner.png" alt="The group's winning restaurant" width="250">
</p>
-->

**Status.** Working MVP, used for a real dinner with groups of friends in November 2026.

## How it works

1. A host creates a session with a starting area, distance and price range, then shares a link or a 6-character code. Friends join without an account.
2. In the lobby, everyone adds restaurants they want, by name, by dish, or from a map. Guests mark themselves ready.
3. The host starts. Everyone swipes on cards dealt in batches, a mix of the group's adds and nearby suggestions from Google Places. Each person gets two vetoes.
4. After each batch the server tallies the swipes. A unanimous yes wins right away. Otherwise the host sends the finalists to a final round or deals another batch. The final round is scored by plurality, Borda count or quadratic voting, whichever the host chose before starting.

## Why I built it

At Harvard, I'm taking a CS2380: Optimized Democracy where I learned various voting rules and the properties and axioms that each satisfy, and I was interested in seeing waht types of settings I can apply this to. Since picking a place to eat at with my friends always took such a long time, I thought that this would be a fun project to create, where I solve a problem that I and many others have, while working on something I liked from class.

## Tech stack

| Layer | Choice |
| --- | --- |
| App | Next.js 16 (App Router), TypeScript, Tailwind CSS v4, Motion |
| Data and auth | Supabase Postgres with row-level security, anonymous sign-in, Realtime |
| Places and maps | Google Places API (New), Maps JavaScript API |
| Tests | Vitest, plus a script that checks the database's access rules against a real project |
| Hosting | Vercel |

## Architecture

```mermaid
flowchart LR
  B["Browser<br/>React client"] -- "reads, swipes, Realtime<br/>(row-level security)" --> S[("Supabase<br/>Postgres, Auth, Realtime")]
  B -- "fetch /api/*" --> R["Next.js route handlers<br/>on Vercel"]
  R -- "secret key" --> S
  R -- "field-masked calls" --> G["Google Places API"]
  B -- "map tiles only" --> M["Maps JavaScript API"]
```

A few decisions that shape the code.

- **Votes are secret at the database level.** Members can read only their own swipes and ballots under row-level security. The server tallies with a secret key, so even a hand-written client can't see the counts.
- **Every status change is a conditional update**, like `where status = 'swiping' and batch = N`. Two people finishing at the same moment can't trigger the tally twice, without locks or a queue.
- **Google keys never reach the browser.** All Places calls go through one server module with explicit field masks. Each card's photo is resolved once and shared by every phone, and unused search results are kept for later batches instead of searching again.
- **The voting rules are pure functions** in [`lib/voting.ts`](lib/voting.ts) with unit tests. Approval with vetoes picks the finalists, then the host's chosen method picks the winner. The method locks when picking starts, so nobody can switch rules after seeing the finalists.
- **Anonymous sign-in** lets friends join from a link in seconds while still giving the database a real user id to enforce rules against.

The full write-up, with a diagram for every flow, the data model and the tradeoffs behind each decision, is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Run it locally

You need Node (the version in `.nvmrc`), a Supabase project with anonymous sign-ins turned on, and a Google Cloud project with Places API (New), the Maps JavaScript API and a Map ID.

```bash
git clone https://github.com/DarrenA339/restaurant-picker.git
cd restaurant-picker
npm install
cp .env.example .env.local      # fill in the values below
npm run dev
```

Before the first run, run the files in `supabase/migrations` in order in the Supabase SQL editor.

| Variable | Where it comes from | Browser? |
| --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | Supabase project settings | Yes |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Supabase API keys | Yes |
| `SUPABASE_SECRET_KEY` | Supabase API keys | No |
| `GOOGLE_PLACES_API_KEY` | Google Cloud, restricted to Places API (New) | No |
| `NEXT_PUBLIC_MAPS_KEY` | Google Cloud, restricted to Maps JavaScript API and your domains | Yes |
| `NEXT_PUBLIC_MAP_ID` | Google Cloud, Map Management | Yes |

## Tests

```bash
npm test             # unit tests for voting, dealing, adding spots and finishing rounds
npm run rls:check    # checks the row-level security rules with real anonymous users
```

`rls:check` needs a Supabase project you don't mind writing test rows to.

## Known limitations

<!-- Update this after the fixes. Keep it short and honest; it reads as judgment, not weakness. -->

- The route handlers and database adapters have no automated tests, and a full session is only tested by hand.
- Swiping up to veto and opening a full-screen map from the swipe screen aren't built yet.
- Tracked in [Issues](../../issues).

## How it was built

<!-- Edit this so every word is accurate. -->
I built Chews with AI tools. I worked out the product and its spec with Claude ([docs/SPEC.md](docs/SPEC.md)), made the product and design decisions, and used Claude Code to implement each phase from plans I reviewed and approved. I tested every phase on my own phone. The spec, [CLAUDE.md](CLAUDE.md) and the commit history record the decisions as they were made.