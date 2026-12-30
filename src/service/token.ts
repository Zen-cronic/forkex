// The token that a worker's service and whoever asks for a report share with the collector.

/** An error never says what the token is, so it is looked at before a header is made of it: a header's error would. */
export function checked(token: unknown): string {
  if (typeof token !== "string" || !/^[\x21-\x7e]+$/.test(token)) throw new Error("the collector's token must be text of printable ASCII characters, without spaces, and not empty");
  return token;
}
export const bearer = (token: string): { authorization: string } => ({ authorization: `Bearer ${checked(token)}` });
