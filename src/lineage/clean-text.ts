// What went wrong, in words that can be printed or kept. Virtax's refusals can repeat the authorization they were sent.
type Failed = { failure?: { class?: unknown; code?: unknown } } | null | undefined;
const hidden = "[key]";

/** The key of the environment, as it is and as a message may write it, and whatever else follows "Bearer". */
function withoutKey(text: string, key = process.env["VIRTAX_API_KEY"]): string {
  const forms = !key ? [] : [key, JSON.stringify(key).slice(1, -1), encodeURIComponent(key), Buffer.from(key).toString("hex"), Buffer.from(key).toString("base64").replace(/=+$/, "")];
  return forms.reduce((left, form) => left.replaceAll(form, hidden), text).replace(/\bbearer\s+(?!\[key\])\S+/gi, `Bearer ${hidden}`);
}

/** Of Virtax's own errors only the kind is told, never the message. */
export function cleanText(thrown: unknown): string {
  try {
    const failure = (thrown as Failed)?.failure;
    if (failure) return withoutKey(`Virtax refused or failed: ${String(failure.class)}, ${String(failure.code)}`);
    return withoutKey(String(thrown));
  } catch {
    return "something that has no text";
  }
}

/** To throw on in its place: without the message, the cause or the stack of what was thrown. */
export const cleanError = (thrown: unknown): Error => new Error(cleanText(thrown).replace(/^Error: /, ""));
