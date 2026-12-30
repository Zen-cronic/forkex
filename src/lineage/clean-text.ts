// What went wrong, in words that can be printed or kept. Virtax's refusals can repeat the authorization they were sent.
type Failed = { failure?: { class?: unknown; code?: unknown; proposed?: unknown } } | null | undefined;
const hidden = "[key]";

const statuses = new Set(["ok", "cancelled", "unknown", "invalid-argument", "deadline-exceeded", "not-found", "already-exists", "permission-denied", "resource-exhausted", "failed-precondition", "aborted", "out-of-range", "unimplemented", "internal", "unavailable", "data-loss", "unauthenticated"]);

/** The key of the environment, as it is and as a message or a code may write it, and whatever else follows "Bearer". */
function withoutKey(text: string, key = process.env["VIRTAX_API_KEY"] ?? ""): string {
  const forms = [key, JSON.stringify(key).slice(1, -1), encodeURIComponent(key), Buffer.from(key).toString("hex"), Buffer.from(key).toString("base64").replace(/=+$/, "")].map((form) => form.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"));
  // The package makes a code of a text in lower case, with "-" for all but letters and digits.
  forms.push((key.match(/[a-z0-9]+/gi) ?? []).join("[^a-z0-9]+"));
  return forms.filter(Boolean).reduce((left, form) => left.replace(new RegExp(form, "gi"), hidden), text).replace(/\bbearer[\s-]+(?!\[key\])\S+/gi, `Bearer ${hidden}`);
}

/**
 * Of Virtax's own errors only the kind is told, never the message. The package marks a code as `proposed` when it is none
 * of those it knows, and then it can be the whole message: of these only the name of a gRPC status is told.
 */
export function cleanText(thrown: unknown): string {
  try {
    const failure = (thrown as Failed)?.failure;
    if (failure) {
      const code = String(failure.code), told = !failure.proposed || statuses.has(code);
      return withoutKey(`Virtax refused or failed: ${String(failure.class)}${told ? `, ${code}` : ""}`);
    }
    return withoutKey(String(thrown));
  } catch {
    return "something that has no text";
  }
}

/** To throw on in its place: without the message, the cause or the stack of what was thrown. */
export const cleanError = (thrown: unknown): Error => new Error(cleanText(thrown).replace(/^Error: /, ""));
