// Moves the chart on the first screen. The page is complete without it: the build has already drawn the end of the run.
// ?at=MS holds the animation at that moment, ?run=copy opens the other run. Both are for recording and for tests.
import { LEAD, drawn, opening, readout, turned } from "./chart.js";

const runs = JSON.parse(document.getElementById("runs").textContent), { name: first, held } = opening(location.search, runs);
const svg = document.getElementById("chart"), sheet = svg.querySelector(".paper"), moving = svg.querySelector(".drawn");
const still = matchMedia("(prefers-reduced-motion: reduce)"), phone = matchMedia("(max-width: 700px)"), narrow = matchMedia("(max-width: 1100px)");
let run = runs.back, now = run.end, playing = 0;

function show(time) {
  now = Math.min(time, run.end);
  sheet.setAttribute("transform", turned(now));
  moving.innerHTML = drawn(run, now, phone.matches ? { k: 1.5, seconds: 34, tag: true, brief: true } : narrow.matches ? { tag: true } : {});
  for (const { name, y, value, words, calls = [], shown } of readout(run, now)) {
    const figure = document.getElementById(`figure-${name}`), [number, ...lines] = figure.children, marks = lines.pop();
    figure.classList.toggle("off", !shown);
    figure.style.setProperty("--y", y);
    number.textContent = value;
    lines.forEach((line, i) => { line.textContent = words[i] ?? ""; });
    if (marks.textContent !== calls.join("")) marks.replaceChildren(...calls.map((call) => Object.assign(document.createElement("i"), { className: `sq ${name}`, textContent: call })));
  }
}
/** One pass at the speed of the recorded run, then rest. */
function play() {
  cancelAnimationFrame(playing);
  if (held !== null) return show(held - LEAD);
  if (still.matches) return show(run.end);
  let began;
  const step = (time) => { began ??= time; show(time - began - LEAD); if (now < run.end) playing = requestAnimationFrame(step); };
  playing = requestAnimationFrame(step);
}
function choose(name) {
  run = runs[name];
  svg.setAttribute("aria-label", run.label);
  for (const key of Object.keys(runs)) document.getElementById(`story-${key}`).hidden = key !== name;
  document.querySelector(`input[value="${name}"]`).checked = true;
}

const replay = document.getElementById("replay");
const offer = () => { replay.hidden = still.matches; };
offer();
for (const width of [phone, narrow]) width.addEventListener("change", () => show(now));
still.addEventListener("change", () => { offer(); if (still.matches) { cancelAnimationFrame(playing); show(run.end); } });
for (const input of document.querySelectorAll('input[name="run"]')) input.addEventListener("change", () => { choose(input.value); play(); });
replay.addEventListener("click", play);
choose(first);
play();

// The menu of a phone closes when a link in it was followed.
const links = document.getElementById("links");
links.addEventListener("click", (event) => { if (event.target.closest("a") && links.matches(":popover-open")) links.hidePopover(); });
