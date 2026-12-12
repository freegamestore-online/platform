/** Public transport is an allowlist. Provider arguments/results remain private. */
import { activityPayload, readActivity } from "../../../contracts/coder/v1/activity";
import { taskText } from "./prompt-tasks";
import type { Message, ToolCall } from "./providers/types";

export function publicEvent(
  event: { type: string; data: string },
  turnId?: string,
  calls: ToolCall[] = [],
): { type: string; data: string } | null {
  if (["tool_call", "tool_result", "tool_progress"].includes(event.type)) {
    try {
      const row = JSON.parse(event.data);
      const call = calls.find((candidate) => candidate.id === row.id);
      const name = call?.name ?? row.name ?? row.tool;
      const interrupted = typeof row.result === "string" && /^Interrupted:/i.test(row.result);
      const fileTool = ["read_file", "write_file", "delete_file", "search_files", "list_files"].includes(name);
      const failed =
        row.isError === true ||
        (!fileTool && typeof row.result === "string" && /^(?:Error|Tool .* threw)|Deploy FAILED:|build FAILED:/i.test(row.result));
      const activity = readActivity({
        ...call,
        ...row,
        input: call?.input ?? row.input,
        turnId,
        phase: row.phase ?? (event.type === "tool_result" ? (interrupted ? "interrupted" : failed ? "failed" : "completed") : "running"),
      });
      return activity
        ? {
            type: event.type,
            data: JSON.stringify({
              ...activityPayload(activity),
              ...(activity.name === "run_compliance_check" && Array.isArray(row.checks)
                ? {
                    checks: row.checks
                      .slice(0, 20)
                      .flatMap((check: Record<string, unknown>) =>
                        typeof check.name === "string" && ["pass", "fail"].includes(String(check.status))
                          ? [{ name: taskText(check.name, 100), status: check.status }]
                          : [],
                      ),
                  }
                : {}),
            }),
          }
        : null;
    } catch {
      return null;
    }
  }
  if (event.type === "text" || event.type === "error") return { ...event, data: taskText(event.data, 100_000) };
  // Deploy events may contain provider logs/URLs/config. Keep only the UI contract.
  if (event.type === "deploy_status") {
    try {
      const row = JSON.parse(event.data);
      return {
        type: event.type,
        data: JSON.stringify({
          phase: row.phase,
          ...(typeof row.appUrl === "string" && /^https:\/\/[^/?#@]+[^?#]*$/.test(row.appUrl) ? { appUrl: row.appUrl } : {}),
          ...(typeof row.deployUrl === "string" && /^https:\/\/[^/?#@]+[^?#]*$/.test(row.deployUrl) ? { deployUrl: row.deployUrl } : {}),
          ...(typeof row.error === "string" ? { error: taskText(row.error, 1000) } : {}),
          ...(typeof row.progress === "string" ? { progress: taskText(row.progress, 300) } : {}),
          steps: Array.isArray(row.steps)
            ? row.steps.map((step: Record<string, unknown>) => ({
                name: taskText(String(step.name ?? ""), 100),
                status: step.status,
                detail: taskText(String(step.detail ?? ""), 300),
              }))
            : [],
        }),
      };
    } catch {
      return null;
    }
  }
  return event;
}

export function publicHistory(messages: Message[]) {
  const calls = messages.flatMap((message) => message.toolCalls ?? []);
  return messages.map((message) => ({
    role: message.role,
    content: taskText(message.content, 100_000),
    ts: message.ts,
    turnId: message.turnId,
    toolCalls: message.toolCalls?.flatMap((call) => {
      const event = publicEvent({ type: "tool_call", data: JSON.stringify(call) }, message.turnId);
      return event ? [JSON.parse(event.data)] : [];
    }),
    toolResults: message.toolResults?.flatMap((result) => {
      const event = publicEvent(
        {
          type: "tool_result",
          data: JSON.stringify({
            id: result.id,
            result: result.content,
            isError: result.isError,
            searchResult: result.searchResult,
            phase:
              result.isError !== false && /^Interrupted:/i.test(result.content)
                ? "interrupted"
                : result.isError === true
                  ? "failed"
                  : result.isError === false || (message.turnId && result.searchResult)
                    ? "completed"
                    : "unconfirmed",
          }),
        },
        message.turnId,
        calls,
      );
      return event ? [JSON.parse(event.data)] : [];
    }),
  }));
}
