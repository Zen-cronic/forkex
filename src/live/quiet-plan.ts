// What one pair of runs will do, drawn from a seed and the pair's number alone: only whole hashes and sums of numbers are
// used, never a clock or Math.random, so the same seed gives the same plans on every computer.
import { createHash } from "node:crypto";

/** `after` is a pause in ms: from the start of the call before it with `beside`, else from when all calls before it are over. `takes` is how long the provider takes. */
export interface Call { after: number; takes: number; beside?: true }
export interface Plan {
  number: number;
  /** What is made from the point: a copy beside the agent's machine, or a replacement for it once it is done. */
  action: "fork" | "rollback";
  calls: Call[];
  /** The point is asked for so many ms after the provider got this call. The first one is 0. */
  during: number; at: number;
}
/** What the call has left at least when the point is asked for, in ms. To save a point takes less on a cluster of one computer. */
const left = 350;

export function planOf(seed: string, number: number): Plan {
  let drawn = 0;
  /** A whole number from `least` to `most`. */
  const from = (least: number, most: number): number =>
    least + Number(BigInt(`0x${createHash("sha256").update(JSON.stringify([seed, number, ++drawn])).digest("hex")}`) % BigInt(most - least + 1));
  const count = from(3, 5), calls = Array.from({ length: count }, (_, nth): Call => {
    const takes = from(500, 5_000), isBeside = from(1, 3) === 1, pause = from(50, 800), gap = from(100, 400);
    // The last one begins when all others are over, so there is always one that comes after the point.
    return nth === 0 ? { after: 0, takes } : isBeside && nth < count - 1 ? { after: gap, takes, beside: true } : { after: pause, takes };
  });
  const during = from(0, count - 2);
  return { number, action: number % 2 === 1 ? "fork" : "rollback", calls, during, at: from(50, calls[during]!.takes - left) };
}
/** The name of a call in the agent, in its requests and in the receipts. */
export const taskOf = (nth: number): string => `call-${nth + 1}`;
