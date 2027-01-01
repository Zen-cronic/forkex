// What went wrong, in words that can be printed or kept. Whatever is asked may repeat the secret it was sent, so every text
// from outside goes through here first. The package, the service and the scripts share it.

/** Secrets, and what is put in the place of each. */
export type Secrets = ReadonlyMap<string, string>;

const statuses = new Set(["ok", "cancelled", "unknown", "invalid-argument", "deadline-exceeded", "not-found", "already-exists", "permission-denied", "resource-exhausted", "failed-precondition", "aborted", "out-of-range", "unimplemented", "internal", "unavailable", "data-loss", "unauthenticated"]);
/** Part of a secret from this length on is taken out like the whole of it. */
const shortest = 12;

/** A value shorter than this is no secret, and would be found in the middle of our own words. */
export const isSecret = (value: string): boolean => value.length >= 8;

/** The secret as it is, and as a message or a code may write it. */
function formsOf(secret: string): RegExp[] {
  const bytes = Buffer.from(secret);
  const forms = [secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret), bytes.toString("hex"), bytes.toString("base64").replace(/=+$/, "")].map((form) => form.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"));
  // Virtax's package makes a code of a text in lower case, with "-" for all but letters and digits.
  forms.push((secret.match(/[a-z0-9]+/gi) ?? []).join("[^a-z0-9]+"));
  return forms.filter(Boolean).map((form) => new RegExp(form, "gi"));
}
function withoutParts(text: string, secret: string, name: string): string {
  const parts = new Set(Array.from({ length: Math.max(0, secret.length - shortest + 1) }, (_, at) => secret.slice(at, at + shortest)));
  if (parts.size === 0) return text;
  let kept = "", from = 0;
  for (let at = 0; at + shortest <= text.length; at++) {
    if (!parts.has(text.slice(at, at + shortest))) continue;
    let end = at + shortest;
    while (end < text.length && parts.has(text.slice(end + 1 - shortest, end + 1))) end++;
    kept += text.slice(from, at) + name;
    from = end;
    at = end - 1;
  }
  return kept + text.slice(from);
}

/**
 * Takes out these secrets and the key of the environment, in each form and in parts, and whatever else follows "Bearer".
 * A text is cut only afterwards: a part of a secret can be too short to be known.
 */
export function without(text: string, secrets: Secrets = new Map()): string {
  let left = text;
  const key = process.env["VIRTAX_API_KEY"] ?? "";
  const all = [...secrets, ...(isSecret(key) ? [[key, "[key]"] as const] : [])].filter(([secret]) => secret !== "");
  for (const [secret, name] of all) left = withoutParts(formsOf(secret).reduce((rest, form) => rest.replace(form, () => name), left), secret, name);
  return left.replace(/\bbearer[\s-]+(\S+)/gi, (whole, what: string) => (all.some(([, name]) => what.startsWith(name)) ? whole : "Bearer [key]"));
}
/** The beginning of an answer, for a message. */
export const excerpt = (text: string, token = ""): string => without(text, new Map(isSecret(token) ? [[token, "[token]"]] : [])).slice(0, 400);

/** The kind of one of Virtax's own errors, such as "forbidden", and its code, such as "no-room". Either is left out when it is in doubt. */
export interface Kind { kind?: string; code?: string }
/**
 * Never tells the message. The package marks a code as `proposed` when it is none of those it knows, and then it can be the
 * whole message: of these only the name of a gRPC status is told.
 */
export function kindOf(thrown: unknown): Kind | undefined {
  const failure = (thrown as { failure?: { class?: unknown; code?: unknown; proposed?: unknown } } | null | undefined)?.failure;
  if (!failure) return undefined;
  const { class: kind, code, proposed } = failure;
  const isName = (given: unknown): given is string => typeof given === "string" && /^[a-z][a-z0-9-]*$/.test(given) && without(given) === given;
  return { ...(isName(kind) ? { kind } : {}), ...(isName(code) && (!proposed || statuses.has(code)) ? { code } : {}) };
}
export function cleanText(thrown: unknown): string {
  try {
    const known = kindOf(thrown);
    return known ? ["Virtax refused or failed", Object.values(known).join(", ")].filter(Boolean).join(": ") : without(String(thrown));
  } catch {
    return "something that has no text";
  }
}

/** For a log: with the places that a failure of our own came through. */
export function cleanStack(thrown: unknown): string {
  const said = cleanText(thrown), stack = thrown instanceof Error && !("failure" in thrown) ? String(thrown.stack) : "";
  return [said, ...without(stack).split("\n").filter((line) => /^ +at /.test(line))].join("\n");
}

/** To throw on in its place: without the message, the cause or the stack of what was thrown. */
export const cleanError = (thrown: unknown): Error => new Error(cleanText(thrown).replace(/^Error: /, ""));
