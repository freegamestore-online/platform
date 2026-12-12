/** Agent loop: send messages to AI, handle tool calls, repeat until done. */

import { publicEvent } from "./activity";
import type { StoreConfig } from "./config";
import { taskText } from "./prompt-tasks";
import { AnthropicAdapter } from "./providers/anthropic";
import { GitHubModelsAdapter } from "./providers/github";
import { GoogleAdapter } from "./providers/google";
import { OpenAIAdapter } from "./providers/openai";
import { OpenRouterAdapter } from "./providers/openrouter";
import type { AIConfig, Message, ProviderAdapter, StreamEvent, TokenUsage, ToolCall, ToolResult } from "./providers/types";
import { SEARCH_PROGRESS_ERROR, type SearchProgress, searchProgress, searchProgressPrompt } from "./search-progress";
import { fitLiveContext, healPoisonedHistory } from "./session-budget";
import { detectEngine, getSystemPrompt } from "./template";
import { clampToolResultForHistory, executeTool, getToolDefinitions, INFRA_TOOLS } from "./tools";

/**
 * Stable signature for a tool call (name + path + a cheap content hash), used by
 * the loop circuit-breaker to detect an EXACT repeat. Hashing the input keeps the
 * dedup map from retaining large file bodies. Exported for unit testing.
 */
export function toolSignature(tc: ToolCall): string {
  const input = (tc.input ?? {}) as Record<string, unknown>;
  const path = typeof input.path === "string" ? input.path : "";
  const raw = JSON.stringify(input);
  let h = 5381;
  for (let i = 0; i < raw.length; i++) h = (((h << 5) + h) ^ raw.charCodeAt(i)) | 0;
  return `${tc.name}:${path}:${h >>> 0}`;
}

function createAdapter(config: AIConfig): ProviderAdapter {
  const temp = config.temperature ?? 0.7;
  // GitHub Models free tier also caps OUTPUT (~4K tokens for gpt-4o) — a 16K
  // maxTokens request is rejected or truncated mid-file. Clamp it.
  const maxTok = config.provider === "github" ? Math.min(config.maxTokens ?? 4000, 4000) : (config.maxTokens ?? 16384);
  switch (config.provider) {
    case "anthropic":
      return new AnthropicAdapter(config.apiKey, config.model, temp, maxTok);
    case "openai":
      return new OpenAIAdapter(config.apiKey, config.model, undefined, temp, maxTok);
    case "google":
      return new GoogleAdapter(config.apiKey, config.model, temp, maxTok);
    case "github":
      return new GitHubModelsAdapter(config.apiKey, config.model, temp, maxTok);
    // Offered in the Studio and stored in the key vault, but previously had no
    // case here, so every OpenRouter turn failed "Unknown AI provider" (#89).
    case "openrouter":
      return new OpenRouterAdapter(config.apiKey, config.model, temp, maxTok);
    default:
      // config originates from the request/stored config, so an unknown
      // provider can slip past the type. Fail loudly instead of returning
      // undefined and crashing later with "cannot read 'run' of undefined".
      throw new Error(`Unknown AI provider: ${config.provider}`);
  }
}

export interface InfraRequest {
  toolCall: ToolCall;
}

export interface AgentTurnResult {
  newMessages: Message[];
  /** Infra tool calls that need server-side execution by the session */
  infraRequests: InfraRequest[];
  /** Token counts summed across every provider round in this turn */
  tokenUsage: TokenUsage;
  outcome?: "completed" | "failed" | "interrupted";
  reason?: string;
}

export interface SessionContext {
  appId: string | null;
  appName: string | null;
  fileCount: number;
  fileList: string;
  /** Session-scoped record of deleted paths, applied by the next push (#86). */
  deletedFiles?: Set<string>;
  turnId?: string;
  searchProgress?: SearchProgress;
  originalPrompt?: string;
}

/**
 * Run one user turn through the agent loop.
 * Streams events via the writer, handles file tool calls internally.
 * Infra tools (deploy, push_update, etc.) are collected and returned
 * for the session to execute with env access.
 */
/** Tool result stored for a tool call whose real result was never recorded. */
export const INTERRUPTED_TOOL_RESULT =
  "Interrupted: the server restarted before this tool finished, so its outcome is unknown. " +
  "Do not assume it succeeded — check (e.g. check_deploy_status, or re-read the file) before retrying.";

/** Make tool_use/tool_result pairing valid for the provider, which rejects any
 *  tool_use id without a matching tool_result (and vice versa) with a hard 400.
 *
 *  A checkpoint can legitimately hold an INCOMPLETE pair: when one assistant
 *  message calls file tools and infra tools (`[write_file, deploy]`), the file
 *  results are checkpointed first and the infra results merged in only after
 *  the deploy finishes — up to ~10 minutes later. If the Durable Object is
 *  evicted in between, the resumed transcript has a tool_use with no result,
 *  and every later turn failed until /reset (#84). Instead of dropping the
 *  exchange (losing what the model said and did), each missing result is filled
 *  with INTERRUPTED_TOOL_RESULT so the model knows to verify, and results whose
 *  id matches no tool call are dropped. A tool_result with no preceding tool
 *  calls is dropped. Pure: never mutates the input messages. */
export function repairToolPairs(history: Message[]): Message[] {
  const out: Message[] = [];
  for (let i = 0; i < history.length; i++) {
    const m = history[i];
    if (m.role === "tool_result") continue; // orphan: no preceding tool calls
    out.push(m);
    if (m.role !== "assistant" || !m.toolCalls?.length) continue;

    const next = history[i + 1];
    const recorded = next?.role === "tool_result" ? (next.toolResults ?? []) : [];
    if (next?.role === "tool_result") i++;
    const byId = new Map(recorded.map((r) => [r.id, r]));
    out.push({
      ...(next?.role === "tool_result" ? next : { role: "tool_result" as const, content: "" }),
      toolResults: m.toolCalls.map((tc) => byId.get(tc.id) ?? { id: tc.id, content: INTERRUPTED_TOOL_RESULT, isError: true }),
    });
  }
  return out;
}

export async function runAgentTurn(
  config: AIConfig,
  conversationHistory: Message[],
  /** The user's message, or null to RESUME after server-side infra tools ran —
   *  history then ends with their tool_result and the model continues from it. */
  userMessage: string | null,
  files: Map<string, string>,
  writer: WritableStreamDefaultWriter<Uint8Array>,
  storeConfig: StoreConfig,
  ctx?: SessionContext,
  /** Persist the transcript-so-far to durable storage as EACH message is
   *  produced, not only when the whole turn returns. Without this, a reply
   *  streamed live but interrupted before end-of-turn (DO eviction, watchdog,
   *  waitUntil grace expiring) was never saved — reload/other-browser saw the
   *  user's messages with no agent replies. Called with the running newMessages;
   *  the session persists best-effort (fire-and-forget). */
  onCheckpoint?: (newMessages: Message[]) => void,
  /** Liveness signal: fires whenever the turn makes progress — every provider
   *  chunk (tool-call input included, which streams for minutes with no SSE
   *  event) and every event written to the client. The session's hung-turn
   *  detector keys on this, so silence here must mean a genuine stall (#82). */
  onActivity?: () => void,
  onEvent?: (event: { type: string; data: string }) => void,
): Promise<AgentTurnResult> {
  const encoder = new TextEncoder();
  const adapter = createAdapter(config);
  const MAX_LOOPS = 25;
  const toolDefinitions = getToolDefinitions(storeConfig);

  // Build dynamic system prompt with session context. Detect the game's engine
  // from its loaded web/package.json so the agent gets engine-correct authoring
  // guidance (KAPLAY / Phaser / react-three-fiber / raw canvas) instead of the
  // old canvas-only prompt.
  const engine = detectEngine(files);
  let systemPrompt = getSystemPrompt(storeConfig, engine);
  if (ctx) {
    const noun = storeConfig.noun;
    const Noun = storeConfig.Noun;
    const parts: string[] = [`\n\n## Current Session State`];
    parts.push(`- Files in project: ${ctx.fileCount} (${ctx.fileList.slice(0, 300)})`);
    if (ctx.appId) {
      parts.push(`- Deployed ${noun} ID: ${ctx.appId}`);
      parts.push(`- ${Noun} name: ${ctx.appName}`);
      parts.push(`- ${Noun} ID: ${ctx.appId} (deployed)`);
      parts.push(`- Use push_update (not deploy) for changes to this ${noun}.`);
    } else {
      parts.push(`- ${Noun} not yet deployed. Use deploy tool when ready.`);
    }
    systemPrompt += parts.join("\n");
  }
  if (config.provider === "github") {
    systemPrompt +=
      "\n\n## FREE-TIER MODEL LIMITS (important)\n" +
      "You are running on a small free model with tight request/response caps. " +
      "Write VERY small files — under 100 lines each, split into many modules. " +
      "Read only the specific file you need next. Keep prose replies to one short sentence.";
  }

  // Trim conversation history to fit model context limits.
  // GitHub Models free tier limits vary by model:
  //   gpt-4.1: 8K tokens, gpt-4o/4o-mini: 16K+, others: varies
  // System prompt + 14 tools ≈ 2600 tokens.
  // GitHub Models free tier caps the WHOLE request at 8K tokens for gpt-4o
  // (not just gpt-4.1) — system prompt (~2.6K tok) + tools (~1K) + 30K chars of
  // history (~7.5K tok) 413'd every real build ("Request body too large",
  // 2026-07-11). Budget history so the request always fits: ~10K chars ≈ 2.5K
  // tokens leaves headroom under the cap.
  const isSmallContext = config.provider === "github";
  const MAX_HISTORY_CHARS = isSmallContext ? 10000 : 80000;

  function msgSize(m: Message): number {
    let size = m.content?.length || 0;
    if (m.toolCalls) size += JSON.stringify(m.toolCalls).length;
    if (m.toolResults) size += JSON.stringify(m.toolResults).length;
    return size;
  }

  const trimmedHistory = [...conversationHistory];
  let historyChars = trimmedHistory.reduce((sum, m) => sum + msgSize(m), 0);

  // Drop messages from the front until under limit
  while (historyChars > MAX_HISTORY_CHARS && trimmedHistory.length > 2) {
    historyChars -= msgSize(trimmedHistory.shift()!);
  }

  // Fix orphaned messages: first message must be role=user.
  while (trimmedHistory.length > 1 && trimmedHistory[0].role !== "user") {
    trimmedHistory.shift();
  }

  // Every tool_use must have exactly one matching tool_result (#84).
  const cleaned = repairToolPairs(trimmedHistory);

  // Heal poisoned history BEFORE the model sees it: remove any write turn whose
  // content is a placeholder (the model imitates content values from its own
  // history — the angrry loop — so feeding one back, even a "safe" marker, keeps
  // it going). Replaced with a text breadcrumb; the real file stays in the project.
  const sanitized = healPoisonedHistory(cleaned);

  const messages: Message[] =
    userMessage === null ? [...sanitized] : [...sanitized, { role: "user", content: userMessage, ts: Date.now() }];
  // A RESUME context can end with an ASSISTANT message (the trailing write-pair
  // was elided by the storage budget and healed to a text breadcrumb) — Claude
  // rejects assistant-tail conversations ("does not support assistant message
  // prefill", maze-racer resume 2026-07-11). Append a synthetic user nudge for
  // the provider only; it is NOT persisted to the transcript (not in newMessages).
  if (userMessage === null && (messages.length === 0 || messages[messages.length - 1]!.role === "assistant")) {
    messages.push({ role: "user", content: "(continue from where you left off — the files you already wrote are saved)" });
  }
  const newMessages: Message[] = userMessage === null ? [] : [{ role: "user", content: userMessage, ts: Date.now() }];
  const infraRequests: InfraRequest[] = [];
  // Accumulate token usage across every provider round of this turn. Adapters
  // emit "usage" StreamEvents (input on message_start, output on message_delta,
  // etc.); we sum them here so the session can persist real totals.
  const tokenUsage: TokenUsage = { input: 0, output: 0 };

  async function send(event: StreamEvent) {
    onActivity?.();
    const safe = publicEvent(
      event.type === "text" || event.type === "error" ? { ...event, data: taskText(event.data, 100_000, config.apiKey) } : event,
      ctx?.turnId,
    );
    if (!safe) return;
    onEvent?.(safe);
    const line = `data: ${JSON.stringify(safe)}\n\n`;
    // Swallow write failures. If the client disconnected mid-generation (a
    // refresh), the stream write rejects — but that MUST NOT abort the turn.
    // The DO is kept alive by waitUntil, so generation completes and the real
    // reply is persisted; letting the write throw made the turn save an "Error"
    // instead of the reply (the "disappearing conversation" bug). The client
    // reloads the saved transcript via /history.
    await writer.write(encoder.encode(line)).catch(() => {});
  }

  let outcome: AgentTurnResult["outcome"] = "interrupted";
  let reason: string | undefined = "The request reached its bounded work limit and is unfinished. Files are saved; continue to resume.";
  const tag = () => {
    for (const message of newMessages) {
      message.content = taskText(message.content, 100_000, config.apiKey);
      if (ctx?.turnId) message.turnId = ctx.turnId;
    }
  };
  const checkpoint = () => {
    tag();
    onCheckpoint?.(newMessages);
  };
  let retries = 0;
  const MAX_RETRIES = 3;

  // Circuit-breaker state: count identical tool calls (tool + path + content) so a
  // model stuck re-issuing the SAME call — e.g. writing a placeholder stub to one
  // file, "apologizing", repeating (the angrry loop) — is stopped instead of
  // burning the whole loop + token budget. Distinct calls (real iteration) don't
  // accumulate, so legitimate repeated edits to a file are unaffected.
  const toolCallCounts = new Map<string, number>();
  const REPEAT_LIMIT = 3;
  // No-progress breaker: consecutive rounds where EVERY file tool errored. Unlike
  // the exact-repeat breaker above, this catches VARIED flailing — e.g. the angrry
  // loop, where each rejected write had a different placeholder ("[2722 bytes…]",
  // "[3038 bytes…]") to a different file, so no two calls were identical. A single
  // successful file op resets it.
  let evidenceProgress = ctx?.searchProgress;
  let errorStreak = 0;
  const ERROR_STREAK_LIMIT = 4;

  for (let loop = 0; loop < MAX_LOOPS; loop++) {
    // Stagger API calls — wait between rounds to avoid rate limits
    if (loop > 0) {
      const delay = config.provider === "github" ? 2000 : 500;
      await new Promise((r) => setTimeout(r, delay));
    }

    // Free tier: fit the whole live context under the 8K-token request cap —
    // completed write bodies elided, big read results clamped, oldest rounds
    // dropped (all clone-safe; storage keeps the originals). Several 5K read
    // results in one round still 413'd with per-item clamps alone.
    if (isSmallContext && loop > 0) fitLiveContext(messages, 14000);

    let assistantText = "";
    const toolCalls: ToolCall[] = [];
    let rateLimited = false;
    let overloaded = false;

    try {
      for await (const event of adapter.run(systemPrompt, messages, toolDefinitions, onActivity)) {
        if (event.type === "done") continue;
        // Catch rate limit errors and retry after delay
        // Retry only on the adapter's structured verdict (429 / 529), never on
        // the message text (#90).
        if (event.type === "error" && event.retryable) {
          rateLimited = true;
          overloaded = event.status === 529;
          break;
        }
        await send(event);
        if (event.type === "text") {
          assistantText += event.data;
        } else if (event.type === "tool_call") {
          toolCalls.push(JSON.parse(event.data));
        } else if (event.type === "usage") {
          try {
            const u = JSON.parse(event.data) as Partial<TokenUsage>;
            tokenUsage.input += u.input || 0;
            tokenUsage.output += u.output || 0;
          } catch {
            // Malformed usage payload — ignore, it's display-only.
          }
        } else if (event.type === "error") {
          const errMsg: Message = { role: "assistant", content: event.data };
          newMessages.push(errMsg);
          outcome = "failed";
          reason = event.data;
          checkpoint();
          return { newMessages, infraRequests, tokenUsage, outcome, reason: reason ? taskText(reason, 500, config.apiKey) : undefined };
        }
      }
    } catch (err) {
      // The provider call THREW (network error, timeout, 5xx, malformed
      // response). We `break` the outer loop below — but must first record the
      // failure as an assistant message in `newMessages`, exactly like the
      // `event.type === "error"` path above. Otherwise the turn returns with
      // newMessages = [user] only: the session persists just the user's message,
      // the live error (shown via the SSE above) is lost on reload, and the
      // reopened chat shows only "my initial message" — the disappearing-reply
      // bug. Persisting the error lets the user see what failed and retry.
      const errText = assistantText ? `${assistantText}\n\nError: ${String(err)}` : `Error: ${String(err)}`;
      outcome = "failed";
      reason = String(err);
      await send({ type: "error", data: String(err) });
      newMessages.push({ role: "assistant", content: errText });
      checkpoint();
      break;
    }

    // Auto-retry on rate limit with exponential backoff
    if (rateLimited) {
      retries++;
      if (retries > MAX_RETRIES) {
        const note =
          (overloaded
            ? "Error: the AI provider stayed overloaded, so the build stopped here. "
            : "Error: the AI provider rate-limited this key repeatedly, so the build stopped here. ") +
          'Progress so far is saved. Wait a minute or two and say "continue" — or switch provider in settings.';
        outcome = "failed";
        reason = note;
        await send({ type: "error", data: note });
        // PERSIST the failure — this used to go only to the live stream, so a
        // rate-limited turn died with NO transcript entry and no error log:
        // watching admins/users saw "no activity and no errors" (2026-07-11).
        newMessages.push({ role: "assistant", content: note, ts: Date.now() });
        checkpoint();
        break;
      }
      // Anthropic/OpenAI rate windows are per-minute; 5/10/15s barely outlasted
      // them while each retry re-sent the FULL context (burning the budget
      // faster). Back off in window-sized steps instead.
      const retryDelay = 20_000 * retries; // 20s, 40s, 60s
      const why = overloaded ? "The AI provider is overloaded" : "Rate limited";
      await send({ type: "text", data: `\n_${why} — retrying in ${retryDelay / 1000}s (attempt ${retries}/${MAX_RETRIES})..._\n` });
      await new Promise((r) => setTimeout(r, retryDelay));
      loop--; // retry same iteration
      continue;
    }
    retries = 0; // reset on success

    // Circuit-breaker: if any tool call in this round is an exact repeat past the
    // limit, the model is looping without progress. Stop the turn with guidance
    // BEFORE pushing this round's (repeated) assistant/tool_use message, so the
    // transcript stays clean. Placed here so distinct calls still stream normally.
    let stuck: ToolCall | null = null;
    for (const tc of toolCalls) {
      if (["search_files", "read_file", "list_files"].includes(tc.name)) continue; // Evidence recovery below owns read/search loops.
      const sig = toolSignature(tc);
      const n = (toolCallCounts.get(sig) ?? 0) + 1;
      toolCallCounts.set(sig, n);
      if (n > REPEAT_LIMIT) {
        stuck = tc;
        break;
      }
    }
    if (stuck) {
      const path = typeof (stuck.input as Record<string, unknown>)?.path === "string" ? (stuck.input as Record<string, string>).path : "";
      const where = path ? ` on ${path}` : "";
      const note =
        `I got stuck repeating the same \`${stuck.name}\`${where} without making progress, so I stopped instead of ` +
        `looping. This usually means a file's content wasn't coming through correctly. Ask me to rebuild that file ` +
        `from scratch — in smaller pieces if it's large — or send a new message to retry.`;
      outcome = "interrupted";
      reason = note;
      await send({ type: "text", data: `\n\n⚠️ ${note}` });
      const stopMsg: Message = { role: "assistant", content: `${assistantText ? `${assistantText}\n\n` : ""}⚠️ ${note}` };
      newMessages.push(stopMsg);
      checkpoint();
      break;
    }

    const assistantMsg: Message = {
      role: "assistant",
      content: assistantText,
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      ts: Date.now(),
    };
    messages.push(assistantMsg);
    newMessages.push(assistantMsg);
    // Checkpoint the reply the moment it's complete — this is the message the
    // user loses on reload/other-browser when a turn is interrupted before its
    // end-of-turn save.
    checkpoint();

    if (toolCalls.length === 0) {
      outcome = "completed";
      reason = undefined;
      break;
    }

    // Separate file tools (execute now) from infra tools (execute in session)
    const fileToolCalls = toolCalls.filter((tc) => !INFRA_TOOLS.has(tc.name));
    const infraToolCalls = toolCalls.filter((tc) => INFRA_TOOLS.has(tc.name));

    // Execute file tools
    const beforeFiles = new Map(files);
    const results: ToolResult[] = [];
    for (const tc of fileToolCalls) {
      const result = await executeTool(tc, files, storeConfig, ctx?.deletedFiles);
      // Cap tool results kept in the conversation so one call can't dominate the
      // context — read_file gets a large budget so the agent can actually see a
      // whole game file (see clampToolResultForHistory). The live SSE preview to
      // the client stays short (400 chars) — it's a status line, not the record.
      // Free tier: a 24K read_file result alone blows the 8K-token request cap —
      // clamp every tool result much harder so the next round still fits.
      const clamped = clampToolResultForHistory(tc.name, result.content);
      results.push({
        ...result,
        content:
          isSmallContext && clamped.length > 5000
            ? `${clamped.slice(0, 5000)}\n… [trimmed for the free-tier context — read a specific section]`
            : clamped,
      });
      await send({
        type: "tool_result",
        data: JSON.stringify({
          id: tc.id,
          name: tc.name,
          input: tc.input,
          isError: result.isError,
          searchResult: result.searchResult,
          checks:
            tc.name === "run_compliance_check"
              ? result.content
                  .split("\n")
                  .flatMap((line) => {
                    const match = line.match(/^(PASS|FAIL): ([^—]+)/);
                    return match ? [{ name: match[2].trim().slice(0, 100), status: match[1] === "PASS" ? "pass" : "fail" }] : [];
                  })
                  .slice(0, 20)
              : undefined,
        }),
      });
    }

    // Collect infra tools — session will execute them and build the
    // complete tool_result message (with real results, not acks)
    for (const tc of infraToolCalls) {
      infraRequests.push({ toolCall: tc });
    }

    if (infraToolCalls.length > 0) {
      outcome = "completed";
      reason = undefined;
      // Don't add a tool_result to conversation yet — session will
      // build it with real results and add it to messages
      if (fileToolCalls.length > 0) {
        // Add file tool results only (infra results come from session)
        const fileResultMsg: Message = {
          role: "tool_result",
          content: "",
          toolResults: results,
          ts: Date.now(),
        };
        messages.push(fileResultMsg);
        newMessages.push(fileResultMsg);
        checkpoint();
      }
      break;
    }

    // Track the no-progress streak: all file tools in this round errored → the
    // model is flailing (e.g. every write rejected as a placeholder). Any success
    // resets it. (Only file rounds reach here; infra rounds broke above.)
    if (results.length > 0 && results.every((r) => r.isError)) errorStreak++;
    else errorStreak = 0;

    // All tools were file tools — add results and continue the loop
    const toolResultMsg: Message = {
      role: "tool_result",
      content: "",
      toolResults: results,
      ts: Date.now(),
    };
    messages.push(toolResultMsg);
    newMessages.push(toolResultMsg);
    checkpoint();

    const progress = await searchProgress(
      evidenceProgress,
      [assistantMsg, toolResultMsg],
      beforeFiles.size !== files.size || [...files].some(([path, content]) => beforeFiles.get(path) !== content),
    );
    evidenceProgress = progress.progress;
    if (ctx) ctx.searchProgress = progress.progress;
    if (progress.action === "stop") {
      outcome = "interrupted";
      reason = SEARCH_PROGRESS_ERROR;
      newMessages.push({ role: "assistant", content: SEARCH_PROGRESS_ERROR, ts: Date.now() });
      checkpoint();
      await send({ type: "text", data: `\n${SEARCH_PROGRESS_ERROR}` });
      break;
    }
    if (progress.action === "nudge")
      messages.push({ role: "user", content: searchProgressPrompt(ctx?.originalPrompt ?? userMessage ?? "Continue the original request") });
    checkpoint();

    if (errorStreak >= ERROR_STREAK_LIMIT) {
      const note =
        `I hit repeated errors writing files (${errorStreak} rounds in a row) without making progress, so I stopped ` +
        `instead of looping. This happens when a file's content isn't coming through correctly. Your deployed game is ` +
        `unchanged and safe. Please start a fresh chat for this game and describe the change again — it'll apply cleanly.`;
      outcome = "interrupted";
      reason = note;
      await send({ type: "text", data: `\n\n⚠️ ${note}` });
      const stopMsg: Message = { role: "assistant", content: `⚠️ ${note}` };
      newMessages.push(stopMsg);
      checkpoint();
      break;
    }
  }

  if (infraRequests.length === 0) {
    await send({ type: "done", data: "" });
  }
  tag();
  if (outcome === "interrupted" && reason && !newMessages.some((message) => message.content.includes(reason!))) {
    newMessages.push({ role: "assistant", content: reason, ts: Date.now(), turnId: ctx?.turnId });
    checkpoint();
    await send({ type: "text", data: `\n${reason}` });
  }
  return { newMessages, infraRequests, tokenUsage, outcome, reason: reason ? taskText(reason, 500, config.apiKey) : undefined };
}
