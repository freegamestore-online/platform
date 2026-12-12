import { boundPromptTask, MAX_PROMPT_TASKS, type PromptTask, readPromptTask } from "../../../contracts/coder/v1/prompt-tasks";
import { TASK_IDS_KEY, taskKey } from "./prompt-tasks";
/** Separate bounded values keep source/transcript compaction from deleting outcomes. */
export class PromptTaskStore {
  private writes: Promise<void> = Promise.resolve();
  constructor(private storage: Pick<DurableObjectStorage, "get" | "put" | "delete">) {}
  async list(): Promise<PromptTask[]> {
    await this.writes.catch(() => {});
    const ids = (await this.storage.get<string[]>(TASK_IDS_KEY)) ?? [];
    return (await Promise.all(ids.slice(-MAX_PROMPT_TASKS).map((id) => this.storage.get(taskKey(id))))).flatMap((value) => {
      const task = readPromptTask(value);
      return task ? [task] : [];
    });
  }
  put(task: PromptTask, current: () => boolean = () => true): Promise<void> {
    const snapshot = boundPromptTask(structuredClone(task));
    const work = this.writes
      .catch(() => {})
      .then(async () => {
        if (!current()) return;
        const ids = (await this.storage.get<string[]>(TASK_IDS_KEY)) ?? [];
        if (!current()) return;
        const all = [...ids.filter((id) => id !== snapshot.id), snapshot.id];
        await this.storage.put(taskKey(snapshot.id), snapshot);
        await this.storage.put(TASK_IDS_KEY, all.slice(-MAX_PROMPT_TASKS));
        for (const id of all.slice(0, Math.max(0, all.length - MAX_PROMPT_TASKS))) {
          await this.storage.delete(taskKey(id));
          await this.storage.delete(`promptProgress:${id}`);
        }
      });
    this.writes = work;
    return work;
  }
  async get(id: string | undefined): Promise<PromptTask | null> {
    await this.writes.catch(() => {});
    return id ? readPromptTask(await this.storage.get(taskKey(id))) : null;
  }
}
