// Draws a run as a round recorder chart. The pens stand still at the top and the paper turns under them, one turn in ten seconds.
// Colours come from tokens.css, through the class names in page.css.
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
/** How far a line that is `side` further out lies from the time line of `value`. It keeps that distance from the line beside it on a step too, where both lie at a slant. */
const shift = (value, side) => { if (!side) return 0; const r = ring(value) + side, slant = r * (bend(r + 1) - bend(r - 1)) / 2; return bend(r) - bend(ring(value)) - side * Math.hypot(1, slant) / r; };
/** Where the paper has `value` at `time`, `side` further out. */
const spot = (time, value, side = 0) => polar(time * TURN * RAD + bend(ring(value)) + shift(value, side), ring(value) + side);

export const valueAt = (steps, time) => steps.reduce((value, [when, next]) => (when <= time ? next : value), steps[0][1]);

/** How wide the pens draw, in units of the paper: one line for a run on one machine, thinner ones where copies run side by side. */
export const PEN = 13, COPY = 8;
/** Lines that run together lie side by side, with the ground between them: red outside, then one lane for each machine. */
const SPACE = 1.5, MADE = PEN / 2 + SPACE, LANE = COPY + 3.5, lane = (number) => -COPY / 2 - SPACE - number * LANE;
/** The line a pen has drawn by `now`. A step goes along the curve of the time lines, the rest along a ring. A third value in a step moves the line to that lane. */
function ink(steps, now, side) {
  if (steps[0][0] > now) return "";
  // Both ends lie square under the nibs, whatever the lane.
  const level = (number) => -shift(number, side) / TURN / RAD;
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

/** The paper: a ring for each call, a curved line for each half second. */
export function paper() {
  const rings = [], times = [[], []];
  for (let value = 0; value <= STEPS; value++) { const r = n(ring(value)); rings.push(`M-${r} 0a${r} ${r} 0 1 1 0 .01`); }
  for (let i = 0; i < 20; i++) times[i % 2 ? 0 : 1].push(`M${Array.from({ length: 13 }, (_, k) => at(spot(i * 500, (STEPS * k) / 12))).join("L")}`);
  return `<circle class="sheet" r="${R}"/><path class="fine" d="${times[0].join("")}"/><path class="bold" d="${rings.join("")}${times[1].join("")}"/>`;
}
export const turned = (now) => `rotate(${n(-now * TURN)})`;

const text = (x, y, words, name, size, anchor = "start") => `<text class="${name}" x="${n(x)}" y="${n(y)}" font-size="${n(size)}" text-anchor="${anchor}">${words}</text>`;

/** Everything that is true at one moment of the run. */
function moment(run, now) {
  const time = Math.min(now, run.end), machines = run.machines.filter((steps) => steps[0][0] <= time), counts = machines.map((steps) => valueAt(steps, time));
  return { time, count: machines.length, made: valueAt(run.made, time), least: Math.min(...counts), agree: counts.every((value) => value === counts[0]), known: run.names?.filter(([when]) => when <= time).at(-1)?.[1] };
}

/**
 * The figures beside the chart at one moment: what each pen reads, and the gap between them.
 * `calls` are the numbers of the calls that the figure counts, where the run says which.
 * `y` is the height of the number's middle in units of the paper. A run without undone calls has two figures, and they close up.
 */
export function readout(run, now) {
  const { time, count, made, least, agree, known } = moment(run, now), lost = run.marks.filter(({ when, lost }) => when <= time && lost).map(({ lost }) => lost), undone = run.undone ? made - least : 0;
  return [
    { name: "made", y: -415, value: made, words: [made === 1 ? "call made" : "calls made"], shown: true },
    { name: "undone", y: -205, value: undone, words: ["undone"], calls: lost, shown: undone > 0 },
    { name: "kept", y: run.undone ? 75 : -205, value: agree ? least : count, words: count === 1 ? ["remembered"] : agree ? ["remembered", "by each machine"] : ["machines"], calls: count === 1 && known ? known : [], shown: true },
  ];
}

/** Where the figures stand in a picture without a page around it. */
const FIGURES = 580;
/** Everything that moves apart from the paper itself, at one moment of the run. `k` enlarges the words, `print` shows the seconds, `seconds` is their size, `tag` names the two lines at their ends, and the number of undone calls between them, `brief` shortens the notes, and `figures` writes the figures into the drawing, for a picture without a page around it. */
export function drawn(run, now, { k = 1, print = true, seconds = 20, tag = true, brief = false, figures = false } = {}) {
  const { time, made, least } = moment(run, now), swing = (steps) => {
    // The nib needs a tenth of a second for a step.
    const last = steps.filter(([when]) => when <= now).at(-1) ?? steps[0], before = valueAt(steps, last[0] - 1), part = Math.min(1, (now - last[0]) / 100);
    return last[0] > steps[0][0] ? before + (last[1] - before) * part : last[1];
  };
  const past = (when, r, back = 0) => polar((when - time) * TURN * RAD + bend(r) - back / r, r);
  const lanes = run.machines.length, several = lanes > 1, blue = several ? lane(0) : -MADE;
  let out = `<g transform="${turned(time)}">`;
  for (const steps of run.machines) out += `<path class="line kept" stroke-width="${several ? COPY : PEN}" d="${ink(steps, time, blue)}"/>`;
  out += `<path class="line made" stroke-width="${PEN}" d="${ink(run.made, time, MADE)}"/></g>`;

  const high = swing(run.made), low = Math.min(...run.machines.filter((steps) => steps[0][0] <= time).map(swing));
  // Seconds are printed where no pen or arm covers them, which is everywhere but in the upper right.
  if (print) for (let s = 0; s * 1000 < time; s++) { const [x, y] = past(s * 1000, 492 - seconds / 2); if (x < -12 || y > 0) out += text(x, y + seconds * .35, `${s} s`, "print", seconds, "middle"); }
  // Each call has its number beside its step.
  for (const [when, value] of run.made.slice(1)) if (time >= when + 100) { const [x, y] = past(when, ring(value) + 5, 22 + 14 * k); out += text(x, y + 11 * k, value, "count", 34 * k, "middle"); }
  // What happened, in the middle of the paper, with a line to the place where it happened.
  for (const { when, until, words } of run.marks) if (time >= when) {
    // An older label moves further round than its place, which leaves room for the next one.
    const angle = ((when + Math.min(until, time)) / 2 - time) * TURN * RAD + bend(ring(1)), said = brief ? words.slice(1).map((line) => line[0].toUpperCase() + line.slice(1)) : words;
    const [x, y] = polar(angle * (!brief ? 1.5 : several ? .4 : 2.1), 104 * (1 + (k - 1) * .4)), [toX, toY] = polar(angle, ring(1) - 2 * MADE - (several ? (lanes - 1) * LANE : 0));
    const width = 70 * k, height = (said.length * 14 + 6) * k, start = Math.min(width / Math.abs(toX - x), height / Math.abs(toY - y));
    if (start < 0.85) out += `<path class="lead" d="M${n(x + (toX - x) * start)} ${n(y + (toY - y) * start)}L${n(toX)} ${n(toY)}"/>`;
    said.forEach((line, i) => { out += text(x, y + (i * 28 - (said.length - 1) * 14 + 8) * k, line, "note", (i ? 24 : 26) * k, "middle"); });
  }
  // Where the lines begin, a second before the first call.
  if (tag && time > -700) { const angle = (run.made[0][0] - time) * TURN * RAD + bend(HUB) - (24 + 26 * k) / HUB; out += text(HUB * Math.sin(angle), -HUB * Math.cos(angle) + 9 * k, "Start", "note", 26 * k, "middle"); }
  // A pen is a nib on its line. The bracket begins at the ends of the two lines, so its height is the number of undone calls.
  const [highX, highY] = spot(0, high), [lowX, lowY] = spot(0, low), bottom = lowY - blue + (several ? (lanes - 1) * LANE + COPY / 2 : PEN / 2), top = lowY - blue - (several ? COPY : PEN) / 2;
  if (run.undone && made > least && high - low > 0.9) {
    const x = Math.max(highX, lowX) + 46, up = highY - MADE, down = (top + bottom) / 2;
    out += `<path class="gap" d="M${n(highX + 22)} ${n(up)}H${n(x)}V${n(down)}H${n(lowX + 22)}"/>`;
  }
  // The names stand one above the other to the right of the pens, each as near to its line as the one between them allows.
  if (tag) {
    const size = 30 * k, undone = run.undone && made > least ? Math.round(made - least) : 0, up = highY - MADE, down = (top + bottom) / 2, middle = (up + down) / 2, apart = Math.max((down - up) / 2, size * (undone ? 1.15 : .6)), x = Math.max(highX, lowX) + (undone ? 66 : 34);
    out += text(x, middle - apart + size * .36, "calls made", "tag made", size) + (undone ? text(x, middle + size * .36, `${undone} undone`, "tag", size) : "") + text(x, middle + apart + size * .36, "remembered", "tag kept", size);
  }
  out += `<path class="nib kept" d="M${n(lowX - 2)} ${n(top - 7)}h16V${n(bottom + 7)}h-16z"/><path class="nib made" d="M${n(highX - 2)} ${n(highY - MADE - PEN / 2 - 7)}h16v${PEN + 14}h-16z"/>`;
  if (figures) for (const { name, y, value, words, calls = [], shown } of readout(run, now)) if (shown) out += `${text(FIGURES, y + 54, value, `figure-${name}`, 152)}${words.map((line, i) => text(FIGURES, y + 94 + i * 33, line, "said", 29)).join("")}${calls.map((call, i) => `<path class="call ${name}" d="M${FIGURES + i * 44 + 2} ${y + 107}h34v34h-34z"/>${text(FIGURES + i * 44 + 19, y + 133, call, `on-${name}`, 25, "middle")}`).join("")}`;
  return `${out}<circle class="post" r="9"/>`;
}

/** The whole chart as SVG content. */
export const chart = (run, now = run.end, options) => `<g class="paper" transform="${turned(Math.min(now, run.end))}">${paper()}</g><g class="drawn">${drawn(run, now, options)}</g>`;
