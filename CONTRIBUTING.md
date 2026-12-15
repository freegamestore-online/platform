# Contributing to FreeGameStore Platform

## Setup

```bash
pnpm install
```

## Development

```bash
pnpm -r build      # Build all packages
pnpm -r typecheck   # Type-check all packages
pnpm lint           # Lint with Biome
pnpm -r test        # Run all tests
```

## Packages

- `games-sdk` — UI components + hooks for FGS games
- `fgs-cli` — CLI for publishing and managing games
- `compliance` — Automated compliance checks for store submissions

## Code style

Enforced by [Biome](https://biomejs.dev/). Run `pnpm lint` before committing.

## Optional local git hooks

After installing dependencies, opt in with:

```sh
bash scripts/install-hooks.sh
```

Following Heartfull's pattern, this installs two optional git hooks:

- **pre-commit**: Runs `pnpm lint` (Biome) before each commit, catching lint
  errors locally before they're committed.
- **pre-push**: Runs `pnpm lint` before push as a redundant safety check.

Both hooks respect `core.hooksPath`; rerun the installer after changing that
setting. The installer replaces hooks at that path, so preserve any existing
custom hooks first.

Hooks are never installed automatically on clone or dependency installation.
To bypass hooks for a single operation:
- `git commit --no-verify` to bypass pre-commit
- `git push --no-verify` to bypass pre-push

Remove the installed hook files to opt out entirely. CI independently runs the
same lint command on every PR and main push; hooks are a local convenience, not
a safety dependency.

## Cross-store parity checklist

FreeGameStore and FreeAppStore keep fixing the same bug in one store and not
the other. Parity means **each store gets its own implementation of the same
fix**. It never means shared code, packages, keys, secrets or infra. The FAS
mirror of this list is `freeappstore-online/platform#533`. When you fix one of
these in FGS, check the FAS counterpart (and the other way round) and link it
in the issue.

| Area | FGS | FAS counterpart | FGS state |
|---|---|---|---|
| CLI `lib/github.ts`, `lib/style.ts` | local copy | local copy | keep behaviour in sync by hand |
| CLI unused GitHub token / logout | #455 | freeappstore-online/platform#481 | done |
| CLI `API_BASE` persistence | #98 | freeappstore-online/platform#520 | done |
| CLI session TTL constant | — | freeappstore-online/platform#531 | FAS-only; no FGS change needed |
| Host CSP / framing | 7ed001f, b6c7582, #454 | freeappstore-online/platform#477 | done: framing fixed, default CSP enforced without `https:`/`unsafe-inline`/`unsafe-eval` (per-game allowlists in `workers/host/src/csp.ts`), `strictCsp` opt-in, report-only monitoring |
| Agent `fetch_url` SSRF (+ redirects) | #451 | freeappstore-online/platform#474 | done |
| MCP rate and body-size limits | #445 | `workers/mcp/src/ratelimit.ts`, `request-limits.ts` in FAS | done: `withBoundedBody`, `withRateLimits` in `workers/mcp/src/guards.ts` |
| MCP Origin validation | #445 | freeappstore-online/platform#524 | done |
| Reserved ids | #487, #482 | freeappstore-online/platform#515 | one list in `contracts/registry-ownership/v1/contract.ts`; #482 (FAS ids) proposed as divergent, awaiting a decision |
| Compliance checks | #492 | freeappstore-online/platform#479 | done; FGS keeps its own `packages/compliance` |

A row is finished when its issue is closed or the divergence is accepted in
writing on the issue. Update this table in the same commit as the fix.
