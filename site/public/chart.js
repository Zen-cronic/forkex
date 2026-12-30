// Draws a run as a round recorder chart. The pens stand still at the top and the paper turns under them, one turn in ten seconds.
// Units: the paper's radius is 500 and its centre is at 0, 0. Times are milliseconds since the first call. The build and the page both use this file.
const R = 500, HUB = 160, TOP = 465, STEPS = 5, ARM = 380, TURN = 0.036;
const RAD = Math.PI / 180;
/** Where the rods hold a pen, behind its holder. */
const GRIP = 110;
export const LEAD = 400;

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
const MADE = 2.8, lane = (number) => -2.8 - number * 6;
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

const text = (x, y, words, name, size, anchor = "start") => `<text class="${name}" x="${n(x)}" y="${n(y)}" font-size="${size}" text-anchor="${anchor}">${words}</text>`;

/** A pen in its holder, on two parallel rods that keep it level. The red holder stands on its line and the blue one hangs from it. */
function pen(value, name, up, lines, k) {
  const [x, y] = spot(0, value), size = 34 * k, edge = 252 * k, height = (lines.length > 1 ? 80 : 52) * k, s = up ? -1 : 1;
  const px = x + GRIP * k, rod = (d) => `M${n(px)} ${n(y + s * d)}L${n(px + ARM - x)} ${n(-MIDDLE + s * d)}`;
  const label = lines.map((words, i) => text(x + 36 * k, y + (up ? -15 * k : (37 + i * 29) * k), words, "held", i ? 23 * k : size)).join("");
  return `<path class="rod" d="${rod(12 * k)}${rod(38 * k)}"/><path class="${name}" d="M${n(x)} ${n(y)}L${n(x + 28 * k)} ${n(y + s * height)}H${n(edge)}V${n(y)}Z"/>${label}`;
}

/** Everything that moves apart from the paper itself, at one moment of the run. `k` enlarges words and pens for a small chart. */
export function drawn(run, now, { k = 1, words = true, print = words } = {}) {
  const time = Math.min(now, run.end), swing = (steps) => {
    // The nib needs a tenth of a second for a step.
    const last = steps.filter(([when]) => when <= now).at(-1) ?? steps[0], before = valueAt(steps, last[0] - 1), part = Math.min(1, (now - last[0]) / 100);
    return last[0] > steps[0][0] ? before + (last[1] - before) * part : last[1];
  };
  const turn = (point) => { const a = -time * TURN * RAD, [x, y] = point; return [x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a)]; };
  const machines = run.machines.filter((steps) => steps[0][0] <= time);
  const thin = run.machines.length > 1, wide = thin ? 4.4 : 5.4;
  let out = `<g transform="${turned(time)}">`;
  run.machines.forEach((steps) => { out += `<path class="line kept" stroke-width="${wide}" d="${ink(steps, time, lane(0))}"/>`; });
  out += `<path class="line made" stroke-width="5.4" d="${ink(run.made, time, MADE)}"/></g>`;

  const made = valueAt(run.made, time), known = machines.map((steps) => valueAt(steps, time)), least = Math.min(...known), agree = known.every((value) => value === least);
  const high = swing(run.made), low = Math.min(...machines.map(swing));
  if (print) {
    for (let s = 0; s < 10; s++) { const [x, y] = turn(polar(s * 1000 * TURN * RAD + bend(TOP), 482)); if ((k === 1 || x > -365) && (x < 0 || x > 320 || y > 0)) out += text(x, y + 7 * k, `${s} s`, "print", (k > 1 ? 21 * k : 20), "middle"); }
    out += text(0, 52 * k, "One turn takes", "print", 21 * k, "middle") + text(0, 77 * k, "10 seconds", "print", 21 * k, "middle");
  }
  if (words) {
    run.made.slice(1, -1).forEach(([when, value]) => { if (time < when + 100) return; const r = ring(value) - 2 * k, [x, y] = turn(polar(when * TURN * RAD + bend(ring(value)) - (25 * k) / r, r)); out += text(x, y + 9 * k, value, "count", 28 * k, "middle"); });
    for (const { when, words: said, dx, dy, anchor } of run.marks) if (time >= when) {
      // While the place is still under the blue holder, its words wait below the holder.
      const [px, py] = turn(spot(when, 1)), x = px + dx * k, y = py + dy * k, end = x + (anchor === "start" ? 118 : 59) * k;
      const covered = Math.min(1, Math.max(0, end / (70 * k))), under = spot(0, low)[1] + (run.machines.length > 1 ? 114 : 86) * k;
      out += text(x, y + Math.max(0, under - y) * covered, said, "note", 25 * k, anchor);
    }
  }
  // The gap between the pens.
  if (run.undone && made > least && high - low > 0.9) {
    const [x, y] = spot(0, high), below = spot(0, low)[1], line = x + 50 * k;
    out += `<path class="gap" d="M${n(line)} ${n(y + 5)}V${n(below - 5)}M${n(line - 8)} ${n(y + 5)}h16M${n(line - 8)} ${n(below - 5)}h16"/>${text(line + 18 * k, (y + below) / 2 + 11 * k, `${made - least} undone`, "note", 32 * k)}`;
  }
  const count = machines.length, second = count === 1 ? [`${least} remembered`] : agree ? [`${least} remembered`, `by each of ${count} machines`] : [`${count} machines`];
  out += pen(low, "kept", false, second, k) + pen(high, "made", true, [`${made} ${made === 1 ? "call" : "calls"} made`], k);
  const [px, py] = [ARM + GRIP * k, -MIDDLE];
  return `${out}<circle class="post" cx="${n(px)}" cy="${n(py)}" r="${n(46 * k)}"/><circle class="screw" cx="${n(px)}" cy="${n(py - 25 * k)}" r="${n(6 * k)}"/><circle class="screw" cx="${n(px)}" cy="${n(py + 25 * k)}" r="${n(6 * k)}"/><circle class="post" r="17"/><circle class="screw" r="6"/>`;
}

/** The whole chart as SVG content. */
export const chart = (run, now = run.end, options) => `<g class="paper" transform="${turned(Math.min(now, run.end))}">${paper()}</g><g class="drawn">${drawn(run, now, options)}</g>`;
