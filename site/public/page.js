// Moves the chart on the first screen. The page is complete without it: the build has already drawn the end of the run.
// ?at=MS holds the animation at that moment, ?run=copy opens the other run. Both are for recording and for tests.
import { LEAD, drawn, turned } from "./chart.js";

const query = new URLSearchParams(location.search), runs = JSON.parse(document.getElementById("runs").textContent);
const svg = document.getElementById("chart"), sheet = svg.querySelector(".paper"), moving = svg.querySelector(".drawn");
const small = matchMedia("(max-width: 700px)"), still = matchMedia("(prefers-reduced-motion: reduce)");
const held = query.has("at") ? Number(query.get("at")) : null;
let run = runs.back, now = run.end, playing = 0;

function show(time) {
  now = Math.min(time, run.end);
  sheet.setAttribute("transform", turned(now));
  moving.innerHTML = drawn(run, now, { k: small.matches ? 1.34 : 1 });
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

document.getElementById("controls").hidden = false;
const replay = document.getElementById("replay");
const offer = () => { replay.hidden = still.matches; };
offer();
still.addEventListener("change", () => { offer(); if (still.matches) { cancelAnimationFrame(playing); show(run.end); } });
small.addEventListener("change", () => show(now));
for (const input of document.querySelectorAll('input[name="run"]')) input.addEventListener("change", () => { choose(input.value); play(); });
replay.addEventListener("click", play);
choose(query.get("run") in runs ? query.get("run") : "back");
play();
