// Draws a run as a round recorder chart. The pens stand still at the top and the paper turns under them, one turn in ten seconds.
// Units: the paper's radius is 500 and its centre is at 0, 0. Times are milliseconds since the first call. The build and the page both use this file.
const R = 500, HUB = 178, TOP = 465, STEPS = 5, ARM = 262, TURN = 0.036;
const RAD = Math.PI / 180;
export const LEAD = 400;
/** What an address asks for: `?run=` opens one of the runs, `?at=` holds the animation at a moment. Anything else is as if it were not there. */
export function opening(query, runs) {
  const asked = new URLSearchParams(query), name = asked.get("run"), at = asked.get("at")?.trim() ? Number(asked.get("at")) : NaN;
  return { name: name !== null && Object.hasOwn(runs, name) ? name : "back", held: Number.isFinite(at) && at >= 0 ? at : null };
}

const ring = (value) => HUB + ((TOP - HUB) * value) / STEPS;
// A pen swings on an arm, so it moves on a circle around the arm's pivot. All time lines on the paper have that curve.
const MIDDLE = ring(2), REACH = Math.hypot(ARM, MIDDLE), PIVOT = Math.atan2(ARM, MIDDLE);
const bend = (r) => PIVOT - Math.acos((REACH ** 2 + r ** 2 - ARM ** 2) / (2 * REACH * r));
const polar = (angle, r) => [r * Math.sin(angle), -r * Math.cos(angle)];
const n = (x) => String(Math.round(x * 10) / 10);
const at = ([x, y]) => `${n(x)} ${n(y)}`;
/** Where the paper has `value` at `time`. `side` moves a line outwards, and as far back in time, so that two lines run side by side. */
const spot = (time, value, side = 0) => { const r = ring(value) + side; return polar(time * TURN * RAD + bend(ring(value)) - side / r, r); };

export const valueAt = (steps, time) => steps.reduce((value, [when, next]) => (when <= time ? next : value), steps[0][1]);

/** Lines that run together lie side by side: red outside, then one lane for each machine. */
const MADE = 2.8, LANE = 9.5, lane = (number) => -2.8 - number * LANE;
/** The line a pen has drawn by `now`. A step goes along the curve of the time lines, the rest along a ring. A third value in a step moves the line to that lane. */
function ink(steps, now, side) {
  if (steps[0][0] > now) return "";
  // Both ends lie square under the nibs, whatever the lane.
  const level = (number) => side / ring(number) / TURN / RAD;
  let [time, value, to] = steps[0], path = `M${at(spot(time + level(value), value, side))}`;
  const change = (number) => { if (number !== undefined) { side = lane(number); path += `L${at(spot(time, value, side))}`; } };
  change(to);
  const along = (until) => { const r = ring(value) + side; path += `A${n(r)} ${n(r)} 0 ${(until - time) * TURN > 180 ? 1 : 0} 1 ${at(spot(until, value, side))}`; time = until; };
  for (const [when, next, move] of steps.slice(1)) {
    if (when > now) break;
    along(when);
    if (next !== value) for (let i = 1; i <= 14; i++) path += `L${at(spot(when, value + ((next - value) * i) / 14, side))}`;
    value = next;
    change(move);
  }
  if (now > time) along(now + level(value));
  return path;
}

/** The printed paper: rings for the number of calls, curved lines for time. */
export function paper() {
  const rings = [[], []], times = [[], []];
  for (let i = 0; i <= STEPS * 4; i++) { const r = n(ring(i / 4)); rings[i % 4 ? 0 : 1].push(`M-${r} 0a${r} ${r} 0 1 1 0 .01`); }
  for (let i = 0; i < 100; i++) times[i % 5 ? 0 : 1].push(`M${Array.from({ length: 13 }, (_, k) => at(spot(i * 100, (STEPS * k) / 12))).join("L")}`);
  return `<circle class="sheet" r="${R}"/><path class="fine" d="${rings[0].join("")}${times[0].join("")}"/><path class="bold" d="${rings[1].join("")}${times[1].join("")}"/>`;
}
export const turned = (now) => `rotate(${n(-now * TURN)})`;

const text = (x, y, words, name, size, anchor = "start") => `<text class="${name}" x="${n(x)}" y="${n(y)}" font-size="${n(size)}" text-anchor="${anchor}">${words}</text>`;

/**
 * A pen in its holder, on two parallel rods that keep it level. The red holder stands on its line and the blue one hangs from it.
 * Several lines end together on a holder with a straight front.
 */
function pen(value, name, up, lines, k, flat) {
  const [x, y] = spot(0, value), s = up ? -1 : 1, height = (lines.length > 1 ? 82 : 52) * k, edge = x + (up ? 230 : 256) * k, middle = y + s * 26 * k, pin = edge + 8 * k;
  const rod = (d) => `M${n(pin)} ${n(middle + d)}L${n(pin + ARM - x)} ${n(-MIDDLE + s * 26 * k + d)}`;
  const label = lines.map((words, i) => text(edge - 17 * k, y + (up ? -15 * k : (37 + i * 29) * k), words, "held", (i ? 23 : 34) * k, "end")).join("");
  return `<path class="rod" d="${rod(-12 * k)}${rod(12 * k)}"/><path class="clamp" d="M${n(edge)} ${n(middle - 21 * k)}h${n(16 * k)}v${n(42 * k)}h${n(-16 * k)}z"/><path class="${name}" d="M${n(x)} ${n(y)}L${n(x + (flat ? 0 : 28 * k))} ${n(y + s * height)}H${n(edge)}V${n(y)}Z"/>${label}`;
}

/** Everything that moves apart from the paper itself, at one moment of the run. `k` enlarges words and pens. */
export function drawn(run, now, { k = 1, print = true, brief = false } = {}) {
  const time = Math.min(now, run.end), swing = (steps) => {
    // The nib needs a tenth of a second for a step.
    const last = steps.filter(([when]) => when <= now).at(-1) ?? steps[0], before = valueAt(steps, last[0] - 1), part = Math.min(1, (now - last[0]) / 100);
    return last[0] > steps[0][0] ? before + (last[1] - before) * part : last[1];
  };
  const past = (when, r, back = 0) => polar((when - time) * TURN * RAD + bend(r) - back / r, r);
  const machines = run.machines.filter((steps) => steps[0][0] <= time), several = run.machines.length > 1;
  let out = `<g transform="${turned(time)}">`;
  for (const steps of run.machines) out += `<path class="line kept" stroke-width="${several ? 4.6 : 5.4}" d="${ink(steps, time, lane(0))}"/>`;
  out += `<path class="line made" stroke-width="5.4" d="${ink(run.made, time, MADE)}"/></g>`;

  const made = valueAt(run.made, time), known = machines.map((steps) => valueAt(steps, time)), least = Math.min(...known), agree = known.every((value) => value === least);
  const high = swing(run.made), low = Math.min(...machines.map(swing));
  // Seconds are printed on the side that is already written, where no pen or arm covers them.
  if (print) for (let s = 0; s * 1000 < time; s++) { const [x, y] = past(s * 1000, 482); if (x < -12) out += text(x, y + 7, `${s} s`, `print${s % 2 ? " odd" : ""}${y > 330 ? " low" : ""}`, 21, "middle"); }
  // Each call has its number beside its step.
  for (const [when, value] of run.made.slice(1)) if (time >= when + 100) { const [x, y] = past(when, ring(value), 25 * k); out += text(x, y + 9 * k, value, "count", 29 * k, "middle"); }
  // What happened, in the middle of the paper, with a line to the place where it happened.
  for (const { when, until, words } of run.marks) if (time >= when) {
    // An older label moves further round than its place, which leaves room for the next one.
    const angle = ((when + Math.min(until, time)) / 2 - time) * TURN * RAD + bend(ring(1)), said = brief ? words.slice(1).map((line) => line[0].toUpperCase() + line.slice(1)) : words;
    const [x, y] = polar(angle * (brief ? 2.1 : 1.5), 104), [toX, toY] = polar(angle, ring(1) - 7 - (several ? 2 * LANE : 0));
    const width = 68 * k, height = (said.length * 14 + 5) * k, start = Math.min(width / Math.abs(toX - x), height / Math.abs(toY - y));
    if (start < 0.85) out += `<path class="lead" d="M${n(x + (toX - x) * start)} ${n(y + (toY - y) * start)}L${n(toX)} ${n(toY)}"/>`;
    said.forEach((line, i) => { out += text(x, y + (i * 28 - (said.length - 1) * 14 + 8) * k, line, "note", (i ? 23 : 25) * k, "middle"); });
  }
  // The gap between the pens.
  if (run.undone && made > least && high - low > 0.9) {
    const [x, y] = spot(0, high), below = spot(0, low)[1], line = x + 50 * k;
    out += `<path class="gap" d="M${n(line)} ${n(y + 5)}V${n(below - 5)}M${n(line - 8)} ${n(y + 5)}h16M${n(line - 8)} ${n(below - 5)}h16"/>${text(line + 18 * k, (y + below) / 2 + 11 * k, `${made - least} undone`, "note", 32 * k)}`;
  }
  const count = machines.length, named = run.names?.filter(([when]) => when <= time).at(-1)?.[1], second = count === 1 ? [`${least} remembered`, ...(named ? [named] : [])] : agree ? [`${least} remembered`, `by each of ${count} machines`] : [`${count} machines`];
  out += pen(low, "kept", false, second, k, count > 1) + pen(high, "made", true, [`${made} ${made === 1 ? "call" : "calls"} made`], k);
  const post = ARM + 251 * k, pins = [[238, -38], [238, -14], [264, 14], [264, 38]].map(([x, y]) => `<circle class="screw" cx="${n(ARM + x * k)}" cy="${n(-MIDDLE + y * k)}" r="${n(5 * k)}"/>`).join("");
  return `${out}<path class="post" d="M${n(post - 28 * k)} ${n(-MIDDLE - 54 * k)}h${n(56 * k)}v${n(108 * k)}h${n(-56 * k)}z"/>${pins}<circle class="post" r="15"/><circle class="screw" r="5"/>`;
}

/** The whole chart as SVG content. */
export const chart = (run, now = run.end, options) => `<g class="paper" transform="${turned(Math.min(now, run.end))}">${paper()}</g><g class="drawn">${drawn(run, now, options)}</g>`;
