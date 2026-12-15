/**
 * Directory-listing metadata for every MCP tool (#514): a human title and the
 * three behaviour hints as explicit booleans. safeTool() refuses to register a
 * tool that has no entry here, so a new tool cannot ship unannotated.
 */
export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  openWorldHint: boolean;
  [key: string]: unknown;
}

export interface ToolMeta {
  title: string;
  annotations: ToolAnnotations;
}

const read = (title: string): ToolMeta => ({
  title,
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
});
const write = (title: string): ToolMeta => ({
  title,
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
});
const destructive = (title: string): ToolMeta => ({
  title,
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
});

export const TOOL_META: Record<string, ToolMeta> = {
  list_games: read('List games'),
  deploy_status: read('Check deploy status'),
  game_info: read('Get game info'),
  game_quality: read('Get game quality report'),
  platform_guide: read('Read platform guide'),
  sdk_reference: read('Read SDK reference'),
  list_files: read('List game files'),
  read_file: read('Read game file'),
  agent_status: read('Check build agent status'),
  whoami: read('Show signed-in account'),
  list_sessions: read('List build sessions'),
  session_history: read('Read session history'),
  mcp_audit_log: read('Read audit log'),
  create_game: write('Create game'),
  agent_build: write('Build game with agent'),
  edit_game: write('Edit game with agent'),
  update_files: destructive('Update game files'),
  delete_game: destructive('Delete game'),
  discard_session: destructive('Discard build session'),
  admin_list_sessions: read('List all sessions (admin)'),
  admin_session_history: read('Read any session history (admin)'),
  admin_send_prompt: write('Send prompt into a session (admin)'),
};

export const MAX_TOOL_NAME_LENGTH = 64;
