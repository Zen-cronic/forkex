// The files of a recording, held against the SHA-256 that its manifest has of each. A report can come out the same from an entry
// that was changed, so what the entries give does not show that they are the ones that were recorded.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

const manifest = "manifest.json";
export const digests = (directory: string): Record<string, string> => Object.fromEntries(readdirSync(directory).filter((file) => file !== manifest).sort()
  .map((file) => [file, createHash("sha256").update(readFileSync(join(directory, file))).digest("hex")]));

/** What does not fit the manifest's `files`, or undefined. */
export function broken(directory: string, files: unknown): string | undefined {
  if (typeof files !== "object" || files === null || Object.keys(files).length === 0) return "the manifest has no SHA-256 of the recording's files";
  const named = files as Record<string, unknown>, there = digests(directory);
  if (isDeepStrictEqual(there, { ...named })) return undefined;
  for (const file of Object.keys(named)) {
    if (!Object.hasOwn(there, file)) return `${file} is missing`;
    if (there[file] !== named[file]) return `${file} is not as it was recorded`;
  }
  return `the manifest does not name ${Object.keys(there).find((file) => !Object.hasOwn(named, file))}`;
}
/** For a copy that was changed on purpose: writes the manifest anew, so that it fits. */
export function seal(directory: string): void {
  const file = join(directory, manifest);
  writeFileSync(file, `${JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")) as object, files: digests(directory) }, null, 1)}\n`);
}
