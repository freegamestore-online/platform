/** Source-only browser previews. Never include credentials or deployment infrastructure. */
export const PREVIEW_MAX_FILES = 200;
export const PREVIEW_MAX_BYTES = 1536 * 1024;
export const PREVIEW_MAX_FILE_BYTES = 512 * 1024;

export function previewFiles(files: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(files)
      .filter(([path, source]) => {
        const parts = path.split("/");
        return (
          typeof source === "string" &&
          path.length <= 300 &&
          !source.includes("\0") &&
          !parts.some(
            (part) => !part || part.startsWith(".") || /^(?:node_modules|dist|coverage|credentials?|secrets?|certs|keys)$/i.test(part),
          ) &&
          !/\.(?:pem|key|p12|pfx|p8)$/i.test(path) &&
          !/(?:^|\/)(?:wrangler(?:\.[^/]*)?|id_rsa|id_ed25519|service[-_]?account|api[-_]?keys?)(?:\.|$)/i.test(path) &&
          !/[\\\u0000-\u001f\u007f]/.test(path)
        );
      })
      .sort(([a], [b]) => a.localeCompare(b)),
  );
}
export function boundedWorkspace(files: Record<string, string>): boolean {
  const values = Object.values(files);
  const sizes = values.map((source) => new TextEncoder().encode(source).byteLength);
  return (
    values.length <= PREVIEW_MAX_FILES &&
    sizes.every((size) => size <= PREVIEW_MAX_FILE_BYTES) &&
    sizes.reduce((a, b) => a + b, 0) <= PREVIEW_MAX_BYTES
  );
}
export async function workspaceRevision(files: Record<string, string>): Promise<string> {
  const entries = Object.entries(files).sort(([a], [b]) => a.localeCompare(b));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(entries)));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
export interface PreviewDiagnostics {
  revision: string;
  errors: string[];
}
/** Untrusted, bounded error strings. No console arguments, automatic repair or AI calls. */
export function parsePreviewDiagnostics(value: unknown): PreviewDiagnostics | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { revision, errors } = value as Record<string, unknown>;
  if (typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision)) return null;
  if (!Array.isArray(errors) || errors.length > 5 || errors.some((error) => typeof error !== "string" || error.length > 2000)) return null;
  return {
    revision,
    errors: [
      ...new Set(
        errors
          .map((error: string) =>
            error
              .replace(/Bearer\s+[^\s"'<>]+/gi, "Bearer [redacted]")
              .replace(/(?:sk-[\w-]{12,}|gh[pousr]_[\w]{12,}|github_pat_[\w]{12,})/g, "[redacted]")
              .trim(),
          )
          .filter(Boolean),
      ),
    ],
  };
}
/** Read a tiny diagnostic body without buffering an arbitrary request. */
export async function readPreviewDiagnostics(request: Request): Promise<PreviewDiagnostics | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 48 * 1024) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return parsePreviewDiagnostics(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    return null;
  }
}
