// The page draws recorded runs. Its build has to stop when a recording does not bear the drawing out, and an address nobody meant must not break the page.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

const root = join(import.meta.dirname, ".."), scratch = mkdtempSync(join(tmpdir(), "forkex-site-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const page = readFileSync(join(root, "site/public/index.html"), "utf8");

let copies = 0;
/** Runs the build's check on a copy, after `change` has edited one file of the run that the fork chart shows. */
function build(file?: string, change?: (content: any) => void) {
  const copy = join(scratch, String(++copies));
  for (const part of ["site", "evidence", "src", "package.json", "README.md"]) cpSync(join(root, part), join(copy, part), { recursive: true });
  if (file && change) {
    const runs = join(copy, "evidence/2026-12-30-local"), run = readdirSync(runs).find((name) => /^forkex-between-2-[0-9a-f]{6}$/.test(name))!;
    const path = join(runs, run, file), content = JSON.parse(readFileSync(path, "utf8"));
    change(content);
    writeFileSync(path, JSON.stringify(content));
  }
  return spawnSync(process.execPath, [join(copy, "site/build.mjs"), "--check"], { encoding: "utf8" });
}

test("the committed page is what the recordings give", () => {
  const { status, stderr } = build();
  assert.equal(status, 0, stderr);
});

test("the build stops at a fork that remembers an inherited answer without a receipt", () => {
  const { status, stderr } = build("manifest.json", ({ machines }) => { machines.find((machine: any) => machine.from).done.answers[0] = "msg_nobody_gave"; });
  assert.notEqual(status, 0);
  assert.match(stderr, /remembers/);
});

test("the build stops when the clock of the machine that made a call disagrees, although its copies carry the same span", () => {
  const { status, stderr } = build("deliveries.json", (deliveries) => {
    const manifest = JSON.parse(readFileSync(join(root, "evidence/2026-12-30-local", readdirSync(join(root, "evidence/2026-12-30-local")).find((name) => /^forkex-between-2-[0-9a-f]{6}$/.test(name))!, "manifest.json"), "utf8"));
    const source = manifest.machines.find((machine: any) => !machine.from), first = source.done.answers[0];
    let changed = 0;
    for (const { machine, otlp } of deliveries) if (machine === source.id) for (const resource of otlp.resourceSpans) for (const scope of resource.scopeSpans) for (const span of scope.spans)
      if (span.attributes?.some((a: any) => a.key === "gen_ai.response.id" && a.value.stringValue === first)) { span.endTimeUnixNano = span.startTimeUnixNano; changed++; }
    assert.ok(changed > 0);
  });
  assert.notEqual(status, 0);
  assert.match(stderr, /clocks/);
});

test("the build stops when a kind of run on several workers was not recorded", () => {
  const copy = join(scratch, String(++copies)), runs = join(copy, "evidence/2026-12-30-workers");
  for (const part of ["site", "evidence", "src", "package.json", "README.md"]) cpSync(join(root, part), join(copy, part), { recursive: true });
  const named = (kind: string): string => join(runs, readdirSync(runs).find((name) => name.includes(`-workers-${kind}-`))!);
  // Under the name of the missing one, so that only what the recording says of itself can tell.
  const missing = named("spread");
  rmSync(missing, { recursive: true });
  cpSync(named("move"), missing, { recursive: true });
  const stops = (): void => {
    const { status, stderr } = spawnSync(process.execPath, [join(copy, "site/build.mjs"), "--check"], { encoding: "utf8" });
    assert.notEqual(status, 0);
    assert.match(stderr, /copies elsewhere/);
  };
  stops();
  // Also when it has the missing one's name inside, and only says what it did.
  const file = join(missing, "manifest.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), run: basename(missing) }));
  stops();
});

test("the page and the README give the same answers of the commands", () => {
  const readme = readFileSync(join(root, "README.md"), "utf8"), [, answer] = /npx forkex report nightly-review<\/span><span>(VERIFIED: 3 [^<]+)</.exec(page)!;
  assert.ok(readme.includes(`\n${answer}\n1 undone call\n`));
});

test("the page and the README give the same rule for a call after close", () => {
  const readme = readFileSync(join(root, "README.md"), "utf8"), limits = readFileSync(join(root, "docs/LIMITS.md"), "utf8");
  for (const words of [readme, limits]) assert.ok(words.includes("a call made after `close()` while Forkex can't be reached"));
  assert.ok(page.includes("a call made after <code>close()</code> while Forkex can’t be reached"));
});

test("the page says when a call that a fork interrupts ends UNVERIFIED, and not that it always does", () => {
  assert.match(page, /a call that a fork interrupts<\/dt><dd>If a copy’s request fails or its answer has no ID, /);
});

test("an address with a moment or a run that does not exist opens the page as usual", async () => {
  const script = "../site/public/chart.js", { opening } = await import(script);
  const runs = { back: {}, copy: {} }, usual = { name: "back", held: null };
  for (const query of ["", "?at=bad", "?at=-700", "?at=Infinity", "?at=", "?at=%20", "?at=+", "?run=constructor", "?run=other"]) assert.deepEqual(opening(query, runs), usual, query);
  assert.deepEqual(opening("?at=2000&run=copy", runs), { name: "copy", held: 2000 });
  assert.deepEqual(opening("?at=0", runs), { name: "back", held: 0 });
});

test("the preview answers an address it cannot read, and goes on", async () => {
  const server = spawn(process.execPath, [join(root, "site/serve.mjs")], { env: { ...process.env, PORT: "0" }, stdio: ["ignore", "pipe", "pipe"] });
  try {
    const [said] = await Promise.race([
      new Promise<[Buffer]>((resolve) => server.stdout.once("data", (data) => resolve([data]))),
      new Promise<never>((_, reject) => server.once("exit", (code) => reject(new Error(`the preview stopped with ${code}`)))),
    ]);
    const port = Number(/:(\d+)/.exec(String(said))![1]);
    const status = (path: string) => new Promise<number | undefined>((resolve, reject) => { request({ port, host: "127.0.0.1", path }, (answer) => { answer.resume(); resolve(answer.statusCode); }).on("error", reject).end(); });
    assert.equal(await status("/100%"), 400);
    assert.equal(await status("/nothing"), 404);
    assert.equal(await status("/"), 200);
  } finally { server.kill(); }
});
