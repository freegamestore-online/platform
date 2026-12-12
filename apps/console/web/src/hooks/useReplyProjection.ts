import { useEffect, useState } from 'react';
import { fetchKidVersion, type KidMode } from '../lib/kidMode';

export const KID_REPLY_TIMEOUT_MS = 12_000;

/** The visible reply is a projection; the technical transcript never changes. */
export function useReplyProjection(
  content: string,
  kid: KidMode | undefined,
  eligible: boolean,
  scope: string,
) {
  const key = JSON.stringify([scope, content, eligible, kid?.age, kid?.vibe]);
  const [result, setResult] = useState<{
    key: string;
    text: string | null;
    failed: boolean;
  } | null>(null);
  const [view, setView] = useState({ key, original: false });
  if (view.key !== key) setView({ key, original: false });
  // biome-ignore lint/correctness/useExhaustiveDependencies: key contains every rewrite input, not object identity.
  useEffect(() => {
    if (!eligible || !kid) return;
    const controller = new AbortController();
    let current = true;
    const timer = setTimeout(() => {
      controller.abort();
      if (current) setResult({ key, text: null, failed: true });
    }, KID_REPLY_TIMEOUT_MS);
    fetchKidVersion(content, kid, controller.signal)
      .then(
        (text) => {
          if (current && !controller.signal.aborted)
            setResult({ key, text: text || null, failed: !text });
        },
        () => {
          if (current && !controller.signal.aborted) setResult({ key, text: null, failed: true });
        },
      )
      .finally(() => clearTimeout(timer));
    return () => {
      current = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, [key]);
  const settled = result?.key === key ? result : null;
  const kidText = eligible ? settled?.text : null;
  const showingKid = !!kidText && (view.key !== key || !view.original);
  const text = showingKid ? kidText : content;
  return {
    text,
    identity: JSON.stringify([key, showingKid]),
    ready: !eligible || !!settled,
    loading: eligible && !settled,
    failed: eligible && settled?.failed === true,
    canToggle: !!kidText,
    showingKid,
    toggle: () => setView({ key, original: view.key === key ? !view.original : true }),
  };
}
