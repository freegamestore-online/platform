# Claude Connectors Directory listing copy

Characters are counted for the submission form limits. The slug is permanent once published.

- **Name** (max 100): FreeGameStore
- **Slug**: freegamestore
- **One-liner** (max 200): Create, edit and publish browser games on FreeGameStore without leaving Claude.
- **Description** (max 2000): Connect Claude to FreeGameStore to build and ship browser games. List your
  games and their live status, check why a deploy failed, read and update game files, create a new game
  from one of ten engine templates, or hand a build to the VibeCode agent. Writes and deletes only ever
  touch games you own; deleting needs an explicit confirmation and every write supports a dry run.
- **Categories**: Developer tools; Games
- **MCP URL**: https://mcp.freegamestore.online/mcp (streamable HTTP, OAuth 2.1 with PKCE)
- **Use cases**: "Show my games and which ones are live"; "Create a canvas game and deploy it";
  "Why did the last deploy of my game fail?"
- **Prerequisites**: a GitHub account (sign-in), and for `agent_build` and `edit_game` an AI provider key
  saved in your FreeGameStore account.
- **Read/write declaration**: reads (13 tools) are read-only; writes (`create_game`, `agent_build`,
  `edit_game`) add or change content; `update_files`, `delete_game` and `discard_session` can overwrite or
  remove content and are marked destructive.
- **Support**: https://freegamestore.online/support
- **Privacy policy**: https://freegamestore.online/privacy
- **Terms**: https://freegamestore.online/terms
