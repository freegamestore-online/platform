import { useCallback, useEffect, useRef, useState } from 'react';
import type { ToolActivity } from '../../../../../contracts/coder/v1/activity';
import {
  type PromptTask,
  readPromptTask,
  readPromptTasks,
  upsertPromptTask,
} from '../../../../../contracts/coder/v1/prompt-tasks';
import {
  activityFromEvent,
  activitySummary,
  applyActivity,
  finishActivities,
  restoreMessages,
} from '../lib/agent-progress';
import { AGENT_URL } from '../lib/agentClient';
import { addBreadcrumb } from '../lib/breadcrumbs';
import { reportError } from '../lib/errorReporter';
import { OpenSupersededError, type Project, useProjects } from './useProjects';

export type { Project };

const DEFAULT_MESSAGES: AgentMessage[] = [
  { role: 'system', content: 'Describe the game you want to build.' },
];

function normalizeDeployState(state: DeployState | null | undefined): DeployState | null {
  if (!state) return null;
  return state.appUrl || !state.deployUrl ? state : { ...state, appUrl: state.deployUrl };
}

/** A single message in the agent conversation (user, assistant, tool, or system). */
export interface AgentMessage {
  role: 'user' | 'assistant' | 'tool' | 'system';
  content: string;
  turnId?: string;
  activity?: ToolActivity;
}

export type { DeployState } from '../types';

import type { DeployState } from '../types';

/** Configuration for the AI provider. The API key is NO LONGER sent from the
 *  browser — it lives in the agent's encrypted server-side vault and is resolved
 *  per-request there. `apiKey` remains optional only for legacy callers. */
export interface AIConfig {
  provider: string;
  model: string;
  apiKey?: string;
  temperature: number;
  maxTokens: number;
}

/** Manages the Studio agent session — chat messages, streaming, deploy state, and project switching. */
export function useAgent(ownerId?: string | null) {
  const projectsMgr = useProjects();
  const sessionId = projectsMgr.currentId;
  const scopeRef = useRef({ ownerId, sessionId, generation: 0 });
  if (scopeRef.current.ownerId !== ownerId || scopeRef.current.sessionId !== sessionId) {
    scopeRef.current = { ownerId, sessionId, generation: scopeRef.current.generation + 1 };
  }
  const [tasks, setTasks] = useState<PromptTask[]>([]);
  // Only a task observed on this browser's accepted chat stream can trigger narration.
  const [acceptedTurnId, setAcceptedTurnId] = useState<string | null>(null);
  const [recovering, setRecovering] = useState(false);
  const [needsRecovery, setNeedsRecovery] = useState(false);
  const needsRecoveryRef = useRef(false);
  const blockRecovery = useCallback((blocked: boolean) => {
    needsRecoveryRef.current = blocked;
    setNeedsRecovery(blocked);
  }, []);
  const ownerRef = useRef(ownerId);
  ownerRef.current = ownerId;
  const [messages, setMessages] = useState<AgentMessage[]>(DEFAULT_MESSAGES);
  // Chat pagination. A refreshed session restores its FULL transcript from the
  // DO, but we only render the last INITIAL_VISIBLE bubbles; "show earlier"
  // reveals PAGE more at a time (scrolling up). Keeps a long build history from
  // dumping hundreds of bubbles at once while never losing any.
  const INITIAL_VISIBLE = 20;
  const PAGE = 10;
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE);
  const showEarlier = useCallback(() => setVisibleCount((c) => c + PAGE), []);
  const [isStreaming, setIsStreaming] = useState(false);
  const [tokensIn, setTokensIn] = useState(0);
  const [tokensOut, setTokensOut] = useState(0);
  const [deployState, setDeployState] = useState<DeployState | null>(null);
  // Which session's history has finished loading (successfully, with an error,
  // or skipped because a stream was already live). Keyed by session id so a
  // project switch automatically reads as "not loaded yet" until its own
  // loadHistory completes — callers that must not act before the transcript is
  // known (the first-build auto-send, #76) gate on `historyLoaded`.
  const [historyLoadedFor, setHistoryLoadedFor] = useState<string | null>(null);
  // Deploy state is updated ONLY through commitDeployState: it computes the next
  // value once, synchronously, against the latest value (not the last render),
  // so callers can act on it without side effects inside a React updater —
  // which React may invoke twice (StrictMode always does), double-starting
  // pollers (#80).
  const deployStateRef = useRef<DeployState | null>(null);
  const commitDeployState = useCallback(
    (update: DeployState | null | ((prev: DeployState | null) => DeployState | null)) => {
      const next = typeof update === 'function' ? update(deployStateRef.current) : update;
      deployStateRef.current = next;
      setDeployState(next);
    },
    [],
  );
  // At most one deploy-status poller; a new poll, a new send, a session switch
  // and unmount all abort the previous one so stale pollers can't overwrite
  // newer state (#80).
  const pollRef = useRef<AbortController | null>(null);
  // The in-flight chat stream, aborted on unmount.
  const streamRef = useRef<AbortController | null>(null);
  // Sticky error banner. Chat/deploy errors used to live only as a chat bubble,
  // so any session reset (e.g. the jump to a fresh "New Game") wiped them and
  // the user never saw what failed. This survives loadHistory/auto-reset and is
  // cleared only on an explicit new send, a project switch, or manual dismiss.
  const [error, setError] = useState<string | null>(null);
  const isStreamingRef = useRef(isStreaming);
  isStreamingRef.current = isStreaming;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  // Stops background loops (deploy polling) from running + calling setState after
  // the studio unmounts — otherwise pollDeployStatus keeps fetching for ~3 min.
  const mountedRef = useRef(true);
  useEffect(() => {
    // Set on (re)mount, not only initialised: StrictMode's simulated
    // unmount/remount runs the cleanup once, which used to leave this false for
    // the component's whole life — so deploy polling silently never ran.
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pollRef.current?.abort();
      streamRef.current?.abort();
    };
  }, []);

  // No client-side message persistence: the agent worker's Durable Object saves
  // the authoritative transcript on every turn, and loadHistory() restores it
  // from /session/:id/history. Mirroring messages into separate console storage
  // store only forked the transcript and raced the DO.

  const resetUI = useCallback(() => {
    pollRef.current?.abort(); // a poll for the previous session must not land here
    streamRef.current?.abort();
    isStreamingRef.current = false;
    setIsStreaming(false);
    setRecovering(false);
    blockRecovery(false);
    setTasks([]);
    setAcceptedTurnId(null);
    setMessages(DEFAULT_MESSAGES);
    setVisibleCount(INITIAL_VISIBLE);
    commitDeployState(null);
    setTokensIn(0);
    setTokensOut(0);
    setError(null);
  }, [commitDeployState, blockRecovery]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: account/session changes invalidate all pending requests and displayed state.
  useEffect(() => {
    resetUI();
    setHistoryLoadedFor(null);
  }, [ownerId, sessionId, resetUI]);

  // Switching sessions mid-stream is unsafe: resetUI() clears messages and
  // loadHistory() refuses to run while streaming, so the still-open SSE reader
  // would append the old turn's deltas onto the new session's blank view (and
  // leave the composer stuck). Block session changes until the stream ends; the
  // UI also disables these controls for feedback.
  const createProject = useCallback(
    (name: string, appId?: string) => {
      if (isStreamingRef.current) return projectsMgr.currentId ?? '';
      const id = projectsMgr.create(name, appId);
      resetUI();
      return id;
    },
    [projectsMgr, resetUI],
  );

  const switchProject = useCallback(
    (id: string) => {
      if (isStreamingRef.current) return;
      addBreadcrumb('game_switch', id);
      projectsMgr.switchTo(id);
      resetUI();
    },
    [projectsMgr, resetUI],
  );

  // Delete a session. Deleting the OPEN one must also clear its chat from the
  // screen: passing projectsMgr.deleteProject straight through promoted the next
  // session to current while the deleted chat's messages and deploy state stayed
  // visible, so the next prompt went to session B under A's context (#79). The
  // survivor's transcript is then loaded by Create's history effect. Refused for
  // the open session mid-stream (the reader would keep appending to the reset
  // view, as with switchProject). Returns whether the delete happened.
  const deleteProject = useCallback(
    (id: string): boolean => {
      const deletingCurrent = id === sessionIdRef.current;
      if (deletingCurrent && isStreamingRef.current) return false;
      addBreadcrumb('session_delete', id);
      projectsMgr.deleteProject(id);
      if (deletingCurrent) resetUI();
      return true;
    },
    [projectsMgr, resetUI],
  );

  // Open an existing game in the studio (import its files if not already local).
  // Surfaces any failure on the sticky error banner instead of silently no-op'ing.
  const openGame = useCallback(
    async (gameId: string): Promise<string | null> => {
      if (isStreamingRef.current) return null;
      addBreadcrumb('game_open', gameId);
      try {
        const id = await projectsMgr.openGame(gameId);
        resetUI();
        return id;
      } catch (e) {
        // OpenSupersededError means the user deliberately switched to a different game
        // while this import was in flight — that's expected and not an error to show.
        if (e instanceof OpenSupersededError) return null;
        const message = (e as Error).message || `Couldn't open ${gameId}.`;
        setError(message);
        reportError({ message, context: JSON.stringify({ op: 'openGame', gameId }) });
        return null;
      }
    },
    [projectsMgr, resetUI],
  );

  // Start a clean chat for an already-built game (keeps the game, resets the
  // conversation). The escape hatch when a session's history has gone bad.
  // freshBusyRef de-dupes concurrent calls for the SAME game: two triggers (a
  // double-click, or the settings deep-link racing the picker button) otherwise
  // both snapshot "no fresh session yet" and each mint one → a spurious empty
  // duplicate session. Guard until the first call resolves.
  const freshBusyRef = useRef<string | null>(null);
  const startFreshChat = useCallback(
    async (gameId: string): Promise<string | null> => {
      if (isStreamingRef.current || freshBusyRef.current === gameId) return null;
      freshBusyRef.current = gameId;
      try {
        const id = await projectsMgr.startFreshChat(gameId);
        resetUI();
        return id;
      } catch (e) {
        if (e instanceof OpenSupersededError) return null;
        const message = (e as Error).message || `Couldn't start a fresh chat for ${gameId}.`;
        setError(message);
        reportError({ message, context: JSON.stringify({ op: 'startFreshChat', gameId }) });
        return null;
      } finally {
        freshBusyRef.current = null;
      }
    },
    [projectsMgr, resetUI],
  );

  const recoverSession = useCallback(
    async (sid: string, controller: AbortController, expectedTurnId?: string) => {
      const recoveryOwner = ownerRef.current;
      const recoveryGeneration = scopeRef.current.generation;
      const current = () =>
        mountedRef.current &&
        sessionIdRef.current === sid &&
        ownerRef.current === recoveryOwner &&
        scopeRef.current.generation === recoveryGeneration;
      if (!current() || controller.signal.aborted) return;
      setRecovering(true);
      for (let attempt = 0; attempt < 120; attempt++) {
        if (!current() || controller.signal.aborted) return;
        try {
          const response = await fetch(`${AGENT_URL}/session/${sid}/history`, {
            credentials: 'include',
            signal: controller.signal,
          });
          if (response.status === 401 || response.status === 403) {
            if (current()) blockRecovery(true);
            if (current())
              setError('Sign in again to reconnect to this run. Queued prompts remain unsent.');
            return;
          }
          if (!response.ok) throw new Error('History temporarily unavailable');
          const history = await response.json();
          if (!current() || controller.signal.aborted) return;
          const recovered = readPromptTasks(history.tasks);
          setTasks(recovered);
          const restored = restoreMessages(history.messages || []);
          if (restored.length) setMessages(restored);
          if (history.deployStatus) commitDeployState(normalizeDeployState(history.deployStatus));
          if (history.tokenUsage) {
            setTokensIn(history.tokenUsage.input ?? 0);
            setTokensOut(history.tokenUsage.output ?? 0);
          }
          setHistoryLoadedFor(sid);
          const expected = expectedTurnId
            ? recovered.find((task) => task.id === expectedTurnId)
            : undefined;
          const running =
            history.running === true || recovered.some((task) => task.status === 'running');
          if (!running) {
            if (expectedTurnId ? expected && expected.status !== 'running' : recovered.length > 0) {
              blockRecovery(false);
              setError(null);
            } else {
              blockRecovery(true);
              setError(
                'This run has no confirmed outcome. Queued prompts remain paused; reload to check before continuing.',
              );
            }
            return;
          }
        } catch {
          if (controller.signal.aborted) return;
        }
        await new Promise<void>((resolve) => {
          const stop = () => {
            window.clearTimeout(timer);
            resolve();
          };
          const timer = window.setTimeout(() => {
            controller.signal.removeEventListener('abort', stop);
            resolve();
          }, 3000);
          controller.signal.addEventListener('abort', stop, { once: true });
        });
      }
      if (current()) blockRecovery(true);
      if (current())
        setError(
          'The connection is still unavailable. Reload to check the existing run before sending another prompt.',
        );
    },
    [commitDeployState, blockRecovery],
  );

  const loadHistory = useCallback(async () => {
    const historyOwner = ownerId;
    const historyGeneration = scopeRef.current.generation;
    if (!sessionId) {
      setMessages(DEFAULT_MESSAGES);
      commitDeployState(null);
      return;
    }
    try {
      if (isStreamingRef.current) return;
      const historyRes = await fetch(`${AGENT_URL}/session/${sessionId}/history`, {
        credentials: 'include',
      });
      // Bail if the user switched projects while this was in flight, so the old
      // session's history can't overwrite the newly-selected one.
      if (
        sessionIdRef.current !== sessionId ||
        ownerRef.current !== historyOwner ||
        scopeRef.current.generation !== historyGeneration
      )
        return;
      // A newly-opened game can auto-send its first build prompt while this
      // request is still in flight. Once streaming starts, the live transcript is
      // authoritative; applying the stale history response would erase the user
      // bubble/status until the next reload.
      if (isStreamingRef.current) return;
      if (historyRes.ok) {
        const historyData = await historyRes.json();
        if (
          sessionIdRef.current !== sessionId ||
          ownerRef.current !== historyOwner ||
          scopeRef.current.generation !== historyGeneration
        )
          return;
        if (isStreamingRef.current) return;
        const recordedTasks = readPromptTasks(historyData.tasks);
        setTasks(recordedTasks);
        const restored = restoreMessages(historyData.messages || []);
        if (restored.length > 0) {
          setMessages(restored);
          setVisibleCount(INITIAL_VISIBLE); // show the last 20 on restore
          commitDeployState(normalizeDeployState(historyData.deployStatus));
          // Restore the running token totals too — /history reports them, but
          // they weren't being read, so a reloaded session always showed
          // "In 0 · Out 0" even after a long build.
          if (historyData.tokenUsage) {
            setTokensIn(historyData.tokenUsage.input ?? 0);
            setTokensOut(historyData.tokenUsage.output ?? 0);
          }
          if (historyData.deployStatus?.phase === 'live' && historyData.appId) {
            projectsMgr.markDeployed(
              sessionId,
              historyData.appId,
              historyData.deployStatus.appUrl || historyData.deployStatus.deployUrl || '',
            );
          } else if (historyData.appName) {
            projectsMgr.rename(sessionId, historyData.appName);
          }
        }
        if (
          (historyData.running === true ||
            recordedTasks.some((task) => task.status === 'running')) &&
          !streamRef.current
        ) {
          const controller = new AbortController();
          streamRef.current = controller;
          isStreamingRef.current = true;
          setIsStreaming(true);
          try {
            await recoverSession(
              sessionId,
              controller,
              recordedTasks.find((task) => task.status === 'running')?.id,
            );
          } finally {
            if (
              streamRef.current === controller &&
              sessionIdRef.current === sessionId &&
              ownerRef.current === historyOwner &&
              scopeRef.current.generation === historyGeneration
            ) {
              streamRef.current = null;
              isStreamingRef.current = false;
              setIsStreaming(false);
              setRecovering(false);
            }
          }
        }
      }
    } catch {
      // The composer remains usable; the next focus/reload can retry history.
    } finally {
      // Completed for this session (unless the user has since switched away).
      if (
        sessionIdRef.current === sessionId &&
        ownerRef.current === historyOwner &&
        scopeRef.current.generation === historyGeneration
      )
        setHistoryLoadedFor(sessionId);
    }
  }, [
    sessionId,
    ownerId,
    projectsMgr.markDeployed,
    projectsMgr.rename,
    commitDeployState,
    recoverSession,
  ]);

  // After the SSE stream drops mid-deploy, the game's GitHub Actions build keeps
  // running (it's independent of the connection). Poll the session status so a
  // successful deploy resolves to "live" instead of a scary "unknown" — the DO
  // writes deployStatus as the build finishes.
  const pollDeployStatus = useCallback(
    async (sid: string, deployUrl?: string) => {
      pollRef.current?.abort();
      const pollOwner = ownerRef.current;
      const ctrl = new AbortController();
      pollRef.current = ctrl;
      // Still the current poller, for a mounted studio on the same session?
      const current = () =>
        !ctrl.signal.aborted &&
        mountedRef.current &&
        sessionIdRef.current === sid &&
        ownerRef.current === pollOwner;
      try {
        for (let i = 0; i < 18; i++) {
          // ~3 min at 10s
          await new Promise((r) => setTimeout(r, 10000));
          if (!current()) return;
          try {
            const res = await fetch(`${AGENT_URL}/session/${sid}/status`, {
              credentials: 'include',
              signal: ctrl.signal,
            });
            if (!res.ok) continue;
            const ds = normalizeDeployState(
              ((await res.json()) as { deployStatus?: DeployState | null }).deployStatus,
            );
            if (!current()) return;
            if (ds?.phase === 'live') {
              commitDeployState(ds);
              setError(null);
              return;
            }
            if (ds?.phase === 'error') {
              commitDeployState(ds);
              setError(ds.error || 'Deploy failed.');
              return;
            }
          } catch {
            /* keep polling (an abort is caught by current() above) */
          }
        }
        // Polling gave up, but the build is almost certainly still running — this
        // is NOT an error. Keep the deploy state in "building" with a hint so the
        // UI shows a calm status, not a red banner. Never downgrade a deploy that
        // has meanwhile reached live/error (e.g. via a newer stream).
        if (!current()) return;
        const prev = deployStateRef.current;
        if (prev?.phase === 'live' || prev?.phase === 'error') return;
        const where = deployUrl ? ` at ${deployUrl.replace('https://', '')}` : '';
        commitDeployState({
          phase: 'building',
          steps: prev?.steps ?? [],
          appUrl: deployUrl ?? prev?.appUrl,
          hint: `Still building${where} — this can take a minute or two. It flips to Live automatically, or reload to check.`,
        });
      } finally {
        if (pollRef.current === ctrl) pollRef.current = null;
      }
    },
    [commitDeployState],
  );

  const sendMessage = useCallback(
    async (message: string, aiConfig: AIConfig, onAccepted?: () => void): Promise<boolean> => {
      if (!sessionId || isStreamingRef.current || needsRecoveryRef.current) return false;
      const streamOwner = ownerId;
      const streamGeneration = scopeRef.current.generation;
      const current = () =>
        mountedRef.current &&
        sessionIdRef.current === sessionId &&
        ownerRef.current === streamOwner &&
        scopeRef.current.generation === streamGeneration;
      isStreamingRef.current = true;
      setAcceptedTurnId(null);
      let accepted = false;
      let taskStatus: PromptTask['status'] | undefined;
      let turnId = `pending-${crypto.randomUUID()}`;
      const localTurn = turnId;
      const turnIds = new Set([localTurn]);
      const streamSession = sessionId;
      let lastStreamEventAt = Date.now();
      let releasedByTerminalStatus = false;
      const controller = new AbortController();
      streamRef.current = controller;
      // This turn streams its own deploy_status; a leftover poll from the last
      // turn must not overwrite it.
      pollRef.current?.abort();
      setIsStreaming(true);
      setError(null);
      setMessages((prev) => [
        ...prev,
        { role: 'user', content: message, turnId },
        { role: 'assistant', content: '', turnId },
      ]);
      let assistantText = '';
      // When a tool interrupts the assistant's prose, the next text delta must
      // open a NEW assistant bubble *below* the tool line. Otherwise post-tool
      // prose is glued onto the pre-tool bubble and renders above the tool
      // activity — wrong order on every multi-tool (i.e. every real build) turn.
      let pendingNewAssistant = false;

      // Update the LAST assistant message in the array
      const updateAssistant = (content: string) => {
        setMessages((prev) => {
          const updated = [...prev];
          for (let i = updated.length - 1; i >= 0; i--) {
            if (updated[i]?.role === 'assistant' && turnIds.has(updated[i]?.turnId ?? '')) {
              updated[i] = { ...updated[i]!, content };
              break;
            }
          }
          return updated;
        });
      };

      // Append streamed assistant text, starting a fresh bubble after a tool.
      const appendAssistant = (delta: string) => {
        lastStreamEventAt = Date.now();
        if (pendingNewAssistant) {
          pendingNewAssistant = false;
          assistantText = '';
          setMessages((prev) => [...prev, { role: 'assistant', content: '', turnId }]);
        }
        assistantText += delta;
        updateAssistant(assistantText);
      };

      const terminalPoll = window.setInterval(async () => {
        if (!current() || !accepted || releasedByTerminalStatus) return;
        if (Date.now() - lastStreamEventAt < 15000) return;
        try {
          if (turnId === localTurn) return;
          const res = await fetch(`${AGENT_URL}/session/${streamSession}/history`, {
            credentials: 'include',
            signal: controller.signal,
          });
          if (!res.ok) return;
          const data = await res.json();
          if (!current()) return;
          const recorded = readPromptTasks(data.tasks).find((task) => task.id === turnId);
          if (recorded && recorded.status !== 'running' && data.running !== true) {
            releasedByTerminalStatus = true;
            isStreamingRef.current = false;
            setIsStreaming(false);
            controller.abort();
            void loadHistory();
          }
        } catch {
          /* status polling is only an escape hatch */
        }
      }, 10000);

      try {
        const chatRes = await fetch(`${AGENT_URL}/session/${sessionId}/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          signal: controller.signal,
          body: JSON.stringify({ message, aiConfig }),
        });
        if (!current()) return false;
        if (!chatRes.ok) {
          const detail =
            (await chatRes.text().catch(() => '')) || `Request failed (${chatRes.status})`;
          setMessages((previous) => previous.filter((entry) => entry.turnId !== localTurn));
          const busy =
            chatRes.status === 409 ||
            (chatRes.status === 429 && detail.includes('turn_in_progress'));
          if (busy) {
            setError(
              'An existing run is still active. Your prompt has not been sent; reconnecting to its progress.',
            );
            await recoverSession(
              streamSession,
              controller,
              turnId === localTurn ? undefined : turnId,
            );
          } else setError(detail);
          return false;
        }
        accepted = true;
        onAccepted?.();

        const reader = chatRes.body!.getReader();
        const decoder = new TextDecoder();
        let buf = '';

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop() || '';

          for (const line of lines) {
            if (!line.startsWith('data: ')) continue;
            lastStreamEventAt = Date.now();
            let evt;
            try {
              evt = JSON.parse(line.slice(6).trim());
            } catch {
              continue;
            }

            // Defense-in-depth: if the session changed out from under this stream,
            // stop applying its events to the (now different) visible transcript.
            if (!current()) continue;

            // A malformed nested payload on one event must not throw out of the
            // read loop (which would truncate the whole turn as a "connection
            // error"). Isolate each event.
            try {
              switch (evt.type) {
                case 'text':
                  appendAssistant(evt.data);
                  break;
                case 'task': {
                  const task = readPromptTask(
                    typeof evt.data === 'string' ? JSON.parse(evt.data) : evt.data,
                  );
                  if (task) {
                    setAcceptedTurnId(task.id);
                    taskStatus = task.status;
                    turnIds.add(task.id);
                    turnId = task.id;
                    setTasks((previous) => upsertPromptTask(previous, task));
                    setMessages((previous) =>
                      previous.map((entry) =>
                        entry.turnId === localTurn ? { ...entry, turnId: task.id } : entry,
                      ),
                    );
                  }
                  break;
                }
                case 'tool_progress':
                case 'tool_call':
                case 'tool_result': {
                  const data = typeof evt.data === 'string' ? JSON.parse(evt.data) : evt.data;
                  setMessages((previous) => {
                    const activity = activityFromEvent(evt.type, data, turnId, previous);
                    return activity ? applyActivity(previous, activity) : previous;
                  });
                  if (evt.type === 'tool_result' && (data.name ?? data.tool) === 'deploy') {
                    addBreadcrumb('deploy', sessionId ?? '');
                    commitDeployState({ phase: 'provisioning', steps: [] });
                  }
                  pendingNewAssistant = true;
                  break;
                }
                case 'usage': {
                  const u = JSON.parse(evt.data);
                  if (u.input) setTokensIn((p) => p + u.input);
                  if (u.output) setTokensOut((p) => p + u.output);
                  break;
                }
                case 'deploy_status': {
                  const ds = normalizeDeployState(JSON.parse(evt.data));
                  if (!ds) break;
                  // The server's error event carries only { phase, error } — no
                  // steps and no indication of which step failed. Preserve the
                  // in-progress steps/phase so DeployLog can highlight the failure.
                  commitDeployState((prev) =>
                    ds.phase === 'error' && prev
                      ? { ...ds, steps: ds.steps ?? prev.steps, failedPhase: prev.phase }
                      : ds,
                  );
                  if (ds.phase === 'error') setError(ds.error || 'Deploy failed');
                  if (ds.phase === 'live' && ds.appUrl && sessionId) {
                    const host = ds.appUrl.replace('https://', '').split('/')[0]?.split('.')[0];
                    if (host) projectsMgr.markDeployed(sessionId, host, ds.appUrl);
                  }
                  break;
                }
                case 'error':
                  appendAssistant(`\nError: ${evt.data}`);
                  setError(String(evt.data));
                  break;
              }
            } catch {
              /* skip a single malformed event, keep the stream alive */
            }
          }
        }
        if (!assistantText && current())
          setMessages((previous) => {
            const finished = finishActivities(previous, turnIds);
            const summary = activitySummary(finished, turnIds);
            return finished.map((entry) =>
              entry.role === 'assistant' && turnIds.has(entry.turnId ?? '') && !entry.content
                ? { ...entry, content: summary }
                : entry,
            );
          });
        if (taskStatus === 'running' && current())
          await recoverSession(
            streamSession,
            controller,
            turnId === localTurn ? undefined : turnId,
          );
        return true;
      } catch (err) {
        if (releasedByTerminalStatus) return accepted;
        if (!current() || controller.signal.aborted) return accepted;
        const errMsg = (err as Error).message || String(err);
        setError(`Connection interrupted: ${errMsg}. Checking the existing run…`);
        await recoverSession(streamSession, controller, turnId === localTurn ? undefined : turnId);
        return accepted;
      } finally {
        window.clearInterval(terminalPoll);
        if (current() && streamRef.current === controller) {
          isStreamingRef.current = false;
          setIsStreaming(false);
          setRecovering(false);
        }
        if (streamRef.current === controller) streamRef.current = null;
        // If the stream ended (cleanly or by a dropped connection) while a deploy
        // was still provisioning/pushing/building — with no terminal live/error
        // deploy_status — don't leave the spinner stuck: poll status (outside any
        // state updater, so it starts exactly once). The Actions build finishes
        // independent of this stream; the poll resolves it to live/error or a
        // friendly "still building" note.
        const pending = deployStateRef.current;
        if (pending && pending.phase !== 'live' && pending.phase !== 'error' && current()) {
          void pollDeployStatus(streamSession, pending.appUrl);
        }
      }
    },
    [
      sessionId,
      ownerId,
      projectsMgr,
      pollDeployStatus,
      loadHistory,
      commitDeployState,
      recoverSession,
    ],
  );

  const dismissError = useCallback(() => setError(null), []);

  return {
    historyLoaded: !!sessionId && historyLoadedFor === sessionId,
    messages,
    tasks,
    acceptedTurnId,
    recovering,
    needsRecovery,
    visibleCount,
    showEarlier,
    isStreaming,
    tokensIn,
    tokensOut,
    deployState,
    error,
    dismissError,
    projects: projectsMgr.projects,
    currentProjectId: projectsMgr.currentId,
    projectsError: projectsMgr.loadError,
    projectsLoading: projectsMgr.loading,
    reloadProjects: projectsMgr.reload,
    sendMessage,
    createProject,
    switchProject,
    openGame,
    startFreshChat,
    loadHistory,
    deleteProject,
  };
}
