# FreeGameStore

This extension connects to the FreeGameStore MCP server at https://mcp.freegamestore.online/mcp.
Sign in with GitHub when asked. It can list your games, check deploy status, read and update game
files, create a game from an engine template, and hand a build or an edit to the VibeCode agent.

Writes and deletes act only on games you own. `delete_game` and `discard_session` need a `confirm`
value equal to the id, and every write tool supports `dry_run`.

Platform guide: https://freegamestore.online/skills.md
