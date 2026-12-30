// The token that a worker's service and whoever asks for a report share with the collector.

/** An error never says what the token is, so it is looked at before a header is made of it: a header's error would. */
export function checked(token: unknown): string {
  if (typeof token !== "string" || !/^[\x21-\x7e]+$/.test(token)) throw new Error("the collector's token must be text of printable ASCII characters, without spaces, and not empty");
  return token;
}
export const bearer = (token: string): { authorization: string } => ({ authorization: `Bearer ${checked(token)}` });
/** The token from the environment variable of this name. */
export function tokenIn(env: Readonly<Record<string, string | undefined>>, name: unknown): string {
  // Whoever wrote the token itself here must not find it in a log.
  if (typeof name !== "string" || !/^[A-Z_][A-Z0-9_]*$/.test(name)) throw new Error("`collect.token` is to be the name of an environment variable, in capitals, and not the token itself");
  if (!env[name]) throw new Error(`the collector's token is to be in the environment variable ${name}, and that is missing or empty`);
  return checked(env[name]);
}
