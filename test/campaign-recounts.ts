// For the tests of the recount: a campaign on the disk, and what the recount says of it.
import { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPlanOf, loadRecount, written, type Part, type Shape } from "./campaign-files.ts";

export const scratch = mkdtempSync(join(tmpdir(), "forkex-recount-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
let made = 0;
/** A campaign with one part in it, and what the recount says of it. */
export async function campaign(shape: Shape = {}, keeps?: (number: number) => boolean) {
  const planOf = await loadPlanOf(), recount = await loadRecount(), folder = join(scratch, `${++made}`, "campaign"), part = written(folder, planOf, shape, keeps);
  return { folder, part, recount: (options?: { raw?: string }) => recount(folder, options) };
}
export const places = ["open", "settle", "claim", "closing", "between", "after"];
export interface Counts { right: number; wrong: number; unverified: number; voids: number }
export function counted(text: string, part: Part): Counts {
  const line = text.split("\n").find((one) => one.startsWith(part)) ?? assert.fail(`no line begins with ${part}: ${text.slice(0, 400)}`);
  const [, right, wrong, unverified, voids] = (/(\d[\d,]*) VERIFIED and right\b.*?(\d[\d,]*) wrong\b.*?(\d[\d,]*) UNVERIFIED\b.*?(\d[\d,]*) void\b/.exec(line) ?? assert.fail(`not the four counts in their order: ${line}`)).map((count) => Number(count.replaceAll(",", "")));
  return { right: right!, wrong: wrong!, unverified: unverified!, voids: voids! };
}
export const passes = ({ text, wrong, faults }: { text: string; wrong: number; faults: string[] }): string => {
  assert.deepEqual([wrong, faults], [0, []], text.slice(0, 600));
  return text;
};
