import { useCallback, useEffect, useRef, useState } from 'react';
import type { PromptTask } from '../../../../../contracts/coder/v1/prompt-tasks';
import type { AgentMessage } from './useAgent';

interface Options {
  scope: string;
  acceptedTurnId?: string | null;
  messages: AgentMessage[];
  tasks: PromptTask[];
  streaming: boolean;
  recovering: boolean;
  blocked: boolean;
  enabled: boolean;
  autoSpeak: boolean;
  supported: boolean;
  preference: string;
  speak: (key: string, text: string) => void;
  cancel: () => void;
}

export function useAutoReplySpeech(options: Options) {
  const {
    scope,
    acceptedTurnId,
    messages,
    tasks,
    streaming,
    recovering,
    blocked,
    enabled,
    autoSpeak,
    supported,
    preference,
  } = options;
  const [candidate, setCandidate] = useState<{
    scope: string;
    id: string;
    preference: string;
  } | null>(null);
  const observed = useRef({ scope, id: acceptedTurnId, streaming });
  const callbacks = useRef(options);
  callbacks.current = options;
  const allowed = enabled && autoSpeak && supported;
  useEffect(() => {
    const previous = observed.current;
    observed.current = { scope, id: acceptedTurnId, streaming };
    if (previous.scope !== scope || (!previous.streaming && streaming)) {
      callbacks.current.cancel();
      setCandidate(null);
      if (previous.scope !== scope) return;
    }
    if (previous.scope !== scope || previous.id !== acceptedTurnId) {
      setCandidate(acceptedTurnId && allowed ? { scope, id: acceptedTurnId, preference } : null);
    }
  }, [scope, acceptedTurnId, streaming, allowed, preference]);
  useEffect(() => {
    if (!allowed || candidate?.scope !== scope || candidate.preference !== preference)
      setCandidate(null);
  }, [allowed, candidate, scope, preference]);
  const eligible =
    candidate?.scope === scope &&
    candidate.id === acceptedTurnId &&
    candidate.preference === preference &&
    allowed &&
    !streaming &&
    !recovering &&
    !blocked &&
    tasks.some((task) => task.id === candidate.id && task.status === 'completed');
  let index = -1;
  if (eligible)
    for (let i = messages.length - 1; i >= 0; i--) {
      if (
        messages[i]?.turnId === candidate.id &&
        messages[i]?.role === 'assistant' &&
        messages[i]?.content.trim()
      ) {
        index = i;
        break;
      }
    }
  const target = index >= 0 && candidate ? `${scope}:${candidate.id}:${index}` : null;
  const targetRef = useRef(target);
  targetRef.current = target;
  const clear = useCallback(() => {
    targetRef.current = null;
    setCandidate(null);
  }, []);
  const speak = useCallback((key: string, text: string) => {
    if (!key || targetRef.current !== key) return;
    // Claim synchronously before React effects can repeat under StrictMode.
    targetRef.current = null;
    setCandidate(null);
    callbacks.current.speak(key, text);
  }, []);
  return { target, speak, clear };
}
