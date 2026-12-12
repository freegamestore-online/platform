import { useCallback, useState } from 'react';
import type { AIConfig } from './useAgent';

export interface QueuedMessage {
  id: string;
  content: string;
  scope: string;
  config?: Omit<AIConfig, 'apiKey'>;
}

/** Unsent prompts live only in memory, scoped to the account and game. Never persist keys. */
export function useMessageQueue(scope = 'default') {
  const [entries, setEntries] = useState<QueuedMessage[]>([]);
  const queue = entries.filter((entry) => entry.scope === scope);
  const add = useCallback(
    (message: string, config?: AIConfig) => {
      const id = crypto.randomUUID();
      const safeConfig = config && {
        provider: config.provider,
        model: config.model,
        temperature: config.temperature,
        maxTokens: config.maxTokens,
      };
      setEntries((previous) => [
        ...previous,
        { id, content: message, scope, ...(safeConfig ? { config: safeConfig } : {}) },
      ]);
      return id;
    },
    [scope],
  );
  const update = useCallback(
    (id: string, content: string) => {
      setEntries((previous) =>
        previous.map((entry) =>
          entry.scope === scope && entry.id === id ? { ...entry, content } : entry,
        ),
      );
    },
    [scope],
  );
  const remove = useCallback(
    (id: string) =>
      setEntries((previous) =>
        previous.filter((entry) => entry.scope !== scope || entry.id !== id),
      ),
    [scope],
  );
  const clear = useCallback(
    () => setEntries((previous) => previous.filter((entry) => entry.scope !== scope)),
    [scope],
  );
  const getFirst = useCallback(() => queue[0] || null, [queue]);
  const removeFirst = useCallback(() => {
    setEntries((previous) => {
      const first = previous.find((entry) => entry.scope === scope);
      return first ? previous.filter((entry) => entry.id !== first.id) : previous;
    });
  }, [scope]);
  return {
    queue,
    add,
    update,
    remove,
    clear,
    getFirst,
    removeFirst,
    isEmpty: queue.length === 0,
    size: queue.length,
  };
}
