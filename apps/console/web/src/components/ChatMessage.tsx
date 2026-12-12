/** Chat message bubble — user, assistant, tool, or system.
 *
 *  When Kid mode is on (Profile → Kid mode), assistant replies are shown in a
 *  kid-friendly, funny rewrite; tapping the bubble flips to the original
 *  technical message. The rewrite is fetched lazily from the agent's free tier
 *  and cached; the original is always what's really in the transcript. */

import { useEffect, useRef } from 'react';
import {
  activityLabel,
  readActivity,
  type ToolActivity,
} from '../../../../../contracts/coder/v1/activity';
import { useReplyProjection } from '../hooks/useReplyProjection';
import type { KidMode } from '../lib/kidMode';
import { Markdown } from './Markdown';
import { cn } from './ui/cn';

// Complete class literals per role (Tailwind scans source text). Each role
// carries its own shape/size so a role override never fights a base utility.
const DEFAULT_CLASS = 'py-[0.55rem] px-3 rounded-xl text-[0.86rem]';
const ROLE_CLASS: Record<string, string> = {
  user: 'self-end bg-accent text-black py-[0.55rem] px-3 rounded-xl rounded-br-[0.15rem] text-[0.86rem]',
  assistant:
    'self-start bg-panel border border-line py-[0.55rem] px-3 rounded-xl rounded-bl-[0.15rem] text-[0.86rem]',
  tool: 'self-start text-[0.72rem] font-[monospace] bg-panel border border-line text-muted py-1 px-2 rounded-[0.35rem]',
  system: 'self-center text-[0.78rem] text-muted bg-transparent py-[0.55rem] px-3 rounded-xl',
};

function Hint({ label }: { label: string }) {
  return <div className="select-none mt-[5px] text-[0.68rem] opacity-65">{label}</div>;
}

export function ChatMessage({
  role,
  content,
  kid,
  live,
  activity,
  canSpeak,
  speaking,
  onSpeak,
  scope = 'default',
  autoReadToken,
  onAutoSpeak,
  onStopSpeaking,
  onViewChange,
}: {
  role: string;
  content: string;
  kid?: KidMode;
  /** True while this is the still-streaming last assistant message — don't
   *  kidify a half-written reply; wait until the turn finishes. */
  live?: boolean;
  activity?: ToolActivity;
  canSpeak?: boolean;
  speaking?: boolean;
  onSpeak?: (text: string) => void;
  scope?: string;
  autoReadToken?: string | null;
  onAutoSpeak?: (text: string) => void;
  onStopSpeaking?: () => void;
  onViewChange?: () => void;
}) {
  const useMarkdown = role === 'assistant';
  const kidEligible = role === 'assistant' && !!kid?.enabled && !live && content.trim().length > 12;

  const projection = useReplyProjection(content, kid, kidEligible, scope);
  const { canToggle, showingKid } = projection;
  const callbacks = useRef({ speaking, onStopSpeaking, onAutoSpeak });
  callbacks.current = { speaking, onStopSpeaking, onAutoSpeak };
  const previousProjection = useRef(projection.identity);
  useEffect(() => {
    if (previousProjection.current !== projection.identity && callbacks.current.speaking)
      callbacks.current.onStopSpeaking?.();
    previousProjection.current = projection.identity;
  }, [projection.identity]);
  useEffect(
    () => () => {
      if (callbacks.current.speaking) callbacks.current.onStopSpeaking?.();
    },
    [],
  );
  const narrated = useRef<string | null>(null);
  useEffect(() => {
    if (autoReadToken && projection.ready && !live && narrated.current !== autoReadToken) {
      narrated.current = autoReadToken;
      callbacks.current.onAutoSpeak?.(projection.text);
    }
  }, [autoReadToken, projection.ready, projection.text, live]);
  const toggleView = () => {
    onViewChange?.();
    if (speaking) onStopSpeaking?.();
    projection.toggle();
  };

  function onClick(e: React.MouseEvent) {
    if (!canToggle) return;
    // Don't hijack taps on links inside the rendered markdown.
    if ((e.target as HTMLElement).closest('a, button, details')) return;
    toggleView();
  }

  const search =
    role === 'tool' && activity?.name === 'search_files'
      ? readActivity(activity, activity.phase)
      : null;
  const searchOutcome = search?.searchResult
    ? `${search.searchResult.matchCount} matches in ${search.searchResult.fileCount} files.`
    : search?.phase === 'failed'
      ? 'Search failed; no result was confirmed.'
      : search?.phase === 'completed'
        ? 'Result details were not retained.'
        : search?.phase === 'interrupted' || search?.phase === 'unconfirmed'
          ? 'No result was confirmed.'
          : 'Waiting for the search result.';

  return (
    <div
      onClick={canToggle ? onClick : undefined}
      role={canToggle ? 'button' : undefined}
      tabIndex={canToggle ? 0 : undefined}
      onKeyDown={
        canToggle
          ? (e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                toggleView();
              }
            }
          : undefined
      }
      className={cn(
        'max-w-[88%] leading-normal [word-break:break-word]',
        ROLE_CLASS[role] ?? DEFAULT_CLASS,
        canToggle && 'cursor-pointer',
        !useMarkdown && 'whitespace-pre-wrap',
      )}
    >
      {search ? (
        <>
          <div>{activityLabel(search)}</div>
          <details className="mt-1 font-sans text-xs">
            <summary className="min-h-10 cursor-pointer content-center">Search details</summary>
            <p className="my-1 break-words">
              Query:{' '}
              {search.query ??
                (search.queryRedacted
                  ? 'Hidden because it may contain sensitive text.'
                  : 'Not retained.')}
            </p>
            <p className="my-1">Scope: saved project files. Installed dependencies are excluded.</p>
            <p className="my-1">{searchOutcome}</p>
            {!!search.searchResult?.references.length && (
              <ul className="list-none p-0 font-mono">
                {search.searchResult.references.map((reference) => (
                  <li key={`${reference.path}:${reference.line}`} className="break-all">
                    {reference.path}:{reference.line}
                  </li>
                ))}
              </ul>
            )}
            {search.searchResult?.referencesLimited && (
              <p className="my-1">Up to 10 safe file/line references are shown.</p>
            )}
          </details>
        </>
      ) : showingKid ? (
        <>
          <div className="whitespace-pre-wrap">{projection.text}</div>
          <Hint label="🧸 kid mode — tap for the grown-up version" />
        </>
      ) : useMarkdown ? (
        <>
          <Markdown text={content} />
          {canToggle && <Hint label="tap for the kid version" />}
          {projection.loading && <Hint label="✨ making a kid version…" />}
          {projection.failed && <Hint label="Kid version unavailable — showing the original." />}
        </>
      ) : (
        content
      )}
      {role === 'assistant' && content.trim() && canSpeak && !live && (
        <button
          type="button"
          aria-label={speaking ? 'Stop speaking' : 'Speak this message'}
          title={speaking ? 'Stop speaking' : 'Speak this message'}
          onClick={(event) => {
            event.stopPropagation();
            onSpeak?.(projection.text);
          }}
          onKeyDown={(event) => event.stopPropagation()}
          className="mt-1 min-h-9 min-w-9 rounded-md bg-transparent text-muted hover:text-accent"
        >
          <span aria-hidden>{speaking ? '■' : '🔊'}</span>
        </button>
      )}
    </div>
  );
}
