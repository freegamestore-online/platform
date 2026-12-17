# Triple Tile Match: plan and scaffold (issue #349)

**Status: scaffolded, not published.** There is no `triple-tile-match` repo, route or registry entry yet.
The registry entry is deliberately not added by hand: the admin worker writes it when the game is
provisioned, and a placeholder owned by someone else would make the real `fgs publish` refuse to bind
to the id (it never overwrites another creator's game).

Research basis: `docs/app-research/simple-games.md`, rank 3 (triple tile-match, a gap in the catalog).

## Spec

- 7 x 6 board = 42 tiles, 8 fruit emoji. Tiles are dealt in sets of three round-robin across the symbols,
  so every symbol appears a multiple of 3 times, then shuffled with a seeded PRNG.
- Tap a tile: it moves to a 7-slot tray, beside tiles of its own kind. Three alike clear and score 10.
- The tray holding 7 tiles after a tap (and no match) is game over. A tap that completes a match is
  resolved first, so it never loses on the way. Clearing the board and the tray wins.
- Daily board: seed is the UTC date (`new Date().toISOString().slice(0, 10)`); the same date always
  gives the same board. A random board is one toggle away.
- Best score in `localStorage` (`triple-tile-match:best`), kept only when beaten.
- Dark mode by `prefers-color-scheme`, sound off until the player turns it on, 44 px tap targets.

## Scaffold

A vanilla scaffold (`index.html` + `game.js` + `game.test.mjs`) was built and tested on the machine that
did this work, at `C:\Users\admin\fgs-scratch\triple-tile-match` (not in any repository). 7 tests pass
(`node --test game.test.mjs`): board counts, tray match, game over, 10 points per match, daily seed, a
match that completes on the tap that would fill the tray, and best-score storage. About 3.8 KB gzip.

It is not the SDK version. Before publishing, port it onto a template (`template-game-grid` or
`template-game-canvas`) to get the standard chrome the issue asks for: `GameShell`, `GameTopbar`,
`GameOverScreen`, `useLeaderboard` (time / moves) and the platform sound/mute handling. The pure logic in
`game.js` and its tests carry over unchanged.

## To ship

1. A creator runs `fgs init triple-tile-match --template grid`, ports the scaffold, and `fgs publish`.
   Provisioning creates the repo, the host route and the registry entry.
2. Run `fgs check` and `fgs screencheck`, and confirm the gzip bundle stays under 300 KB.
3. Close #349 once the game is live.
