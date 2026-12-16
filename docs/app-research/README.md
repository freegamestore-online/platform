# App research — the market research behind `/ideas`

These documents gather game archetypes with proven demand on the mobile app
stores, sized up for FreeGameStore (free, open-source/MIT, no-ads, no-tracking
browser games on the `@freegamestore/games` SDK). They are the human-readable
source for the public [`/ideas`](https://freegamestore.online/ideas) page.

## Pipeline

```
docs/app-research/*.md   →   sites/freegamestore/data/game-ideas.json   →   /ideas
   (research, by hand)          (curated dataset, schema-validated)        (page)
```

The dataset is **not** generated from these docs automatically: an archetype
only reaches `game-ideas.json` after its figures are checked and it is written
up against the schema in `sites/freegamestore/lib/ideas.cjs`, which also
computes buildability from what each idea `requires` vs what FGS can do today.
`node build.js` validates the dataset and fails the build if it is malformed.

## Documents

| File | Categories | Date | In the live dataset? |
|------|-----------|------|----------------------|
| `simple-games.md` | puzzle, board, cards, casual, light arcade | 2026-10-15 | **Yes** — the 40 ideas shipped on `/ideas` |
| `arcade-games.md` | arcade | 2026-11-05 | **Partly** — the top-ranked archetypes are in the dataset (#408) |
| `action-games.md` | action | 2026-11-05 | **Partly** — the top-ranked archetypes are in the dataset (#408) |
| `racing-games.md` | racing | 2026-11-05 | **Partly** — the top-ranked archetypes are in the dataset (#408) |
| `sports-games.md` | sports | 2026-11-05 | **Partly** — the top-ranked archetypes are in the dataset (#408) |
| `rpg-games.md` | rpg | 2026-11-05 | **Partly** — the top-ranked archetypes are in the dataset (#408) |
| `strategy-games.md` | strategy | 2026-11-05 | **Partly** — the top-ranked archetypes are in the dataset (#408) |

The six category docs (added in #407) broaden coverage beyond the
puzzle/casual-heavy `simple-games.md` to all ten FGS registry categories. #408
folded their top-ranked archetypes into `game-ideas.json` (98 ideas in total).
Not every row went in: archetypes that duplicate one already in the dataset, or
that the docs list as not buildable, were left out.

How the figures were carried over: only numbers a doc states as read from a
store listing (install bucket, rating, review count, chart position) are kept
on a leader. Anything a doc labels "unverified" or gives as an estimate
(AppGoblin, AppMagic, developer-reported totals) is left out of the leader
entry rather than published on trust. A card's `demand` score (1-5) takes the
higher of the score implied by those installs and the doc's own evidence rank.

## Conventions

- Lead with lifetime scale (installs, ratings, review counts) and current chart
  position where it can be sourced; mark anything unconfirmed as unverified.
- Prefer generic, un-trademarked mechanics — every archetype carries an IP
  caveat before it can enter the dataset (`caveats` is required by the schema).
- Call out what FGS **cannot** build (server-driven economies, real-time PvP,
  payments) so the dataset marks those archetypes blocked rather than hiding
  them.
