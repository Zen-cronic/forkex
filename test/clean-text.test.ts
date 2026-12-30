// LI6: nothing that the live programs and the command line print or keep has the cluster's key, also when Virtax repeats in
// its refusals the authorization it was sent. Each runs as a process against Virtax's own fake control plane, which runs in
// another one, so that a program ends by itself once it has said its last.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url)), key = "vx_key_made_up_0123456789";
const scratch = mkdtempSync(join(tmpdir(), "forkex-clean-text-"));
symlinkSync(join(root, "node_modules"), join(scratch, "node_modules"));
// The programs build what the machines run, so they get a copy of the project to do it in.
for (const part of ["src", "scripts", "package.json"]) cpSync(join(root, part), join(scratch, part), { recursive: true });
writeFileSync(join(scratch, "plane.mjs"), `
import { appendFileSync } from "node:fs";
import { control, Failed } from "virtax/testing";
const refuses = (process.env.REFUSES ?? "").split(",").filter(Boolean);
const plane = await control({ handlers: Object.fromEntries(refuses.map((method) => [method, (call) => {
  const sent = String(call.metadata.get("authorization")[0]);
  appendFileSync(process.env.SENT, method + " " + sent + "\\n");
  throw new Failed("forbidden", "refused " + sent);
}])) });
// As from the image of Node: what it runs by default goes behind the command that a machine is given.
const disk = { id: "dsk_base", name: "forkex-node24", size: 2 ** 30, ready: true, frozen: false, labels: {}, tags: [], made: { seconds: 1, nanos: 0 }, says: { command: ["docker-entrypoint.sh"], args: ["node"], env: {}, workdir: "/" } };
plane.state.disks.set(disk.id, disk);
plane.state.controls[0].at = "control.invalid";
process.once("SIGTERM", () => {
  appendFileSync(process.env.RAN, JSON.stringify(plane.server.calls.filter(({ method }) => method === "Machine.Create").map(({ request }) => request.start.oci?.inside.run.command ?? null)));
  process.exit();
});
console.log(plane.server.port);
`);
const echoing = createServer((asked, answer) => { asked.resume().on("end", () => answer.writeHead(403).end(`refused Bearer ${key}`)); });
const address = new Promise<string>((resolve) => { echoing.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(echoing.address() as AddressInfo).port}`)); });
after(() => { echoing.closeAllConnections(); echoing.close(); rmSync(scratch, { recursive: true, force: true }); });

const running = new Set<ChildProcess>();
after(() => { for (const child of running) child.kill("SIGKILL"); });
function begin(args: string[], env: Record<string, string>): { child: ChildProcess; ended: Promise<void>; said: () => string } {
  const child = spawn(process.execPath, ["--no-warnings", ...args], { cwd: scratch, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  running.add(child);
  let all = "";
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (part: string) => { all += part; });
  return { child, ended: new Promise((resolve) => child.once("close", () => { running.delete(child); resolve(); })), said: () => all };
}
let nth = 0;
async function play(program: string[], refuses: string[], env: Record<string, string> = {}) {
  const [out, sent, ran] = ["out", "sent", "ran"].map((name) => join(scratch, `${name}-${++nth}`)) as [string, string, string];
  const plane = begin([join(scratch, "plane.mjs")], { REFUSES: refuses.join(), SENT: sent, RAN: ran });
  await new Promise<void>((resolve) => { plane.child.stdout!.once("data", () => resolve()); void plane.ended.then(resolve); });
  const port = plane.said().trim();
  assert.match(port, /^\d+$/, "control: the fake control plane runs");
  const { child, ended, said } = begin(["--import", new URL("only-fake.ts", import.meta.url).href, ...program.map((arg) => (arg === "OUT" ? out : arg))],
    { VIRTAX_API: "127.0.0.1", VIRTAX_API_KEY: key, INSTEAD: port, FORKEX_DISK: "forkex-node24", LEFT: join(scratch, "left"), ...env });
  const timer = setTimeout(() => child.kill("SIGKILL"), 80_000);
  await ended;
  clearTimeout(timer);
  plane.child.kill("SIGTERM");
  await plane.ended;
  const kept = existsSync(out) ? readdirSync(out, { recursive: true, withFileTypes: true }).filter((file) => file.isFile()).map((file) => readFileSync(join(file.parentPath, file.name), "utf8")) : [];
  return { all: said(), kept, code: child.exitCode, sent: existsSync(sent) ? readFileSync(sent, "utf8") : "", ran: JSON.parse(readFileSync(ran, "utf8")) as (string[] | null)[] };
}
/** As Virtax's package makes a code of a message. In a text made so, the key is found in upper and lower case, and with any signs in it. */
const asCode = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, "-");
function assertNoKey(text: string, where: string): void {
  assert.ok(!text.includes(key), `the key was ${where}`);
  assert.ok(!asCode(text).includes(asCode(key)), `the key was ${where}, in the form of a code`);
}
function assertClean({ all, kept, sent }: Awaited<ReturnType<typeof play>>, refuses: string[]): void {
  assertNoKey(all, "printed");
  assertNoKey(kept.join("\n"), "kept in a file");
  for (const method of refuses) assert.ok(sent.includes(`${method} Bearer ${key}`), `control: ${method} was refused, with the key in the refusal: ${all.slice(0, 400)}`);
}

const programs: [string, string[], string[], RegExp][] = [
  ["the measurement, while it measures", ["src/live/lineage.ts", "--out", "OUT", "--forks", "1"], ["Disk.List"], /FAILED .*forbidden/],
  ["the measurement, while it cleans up", ["src/live/lineage.ts", "--out", "OUT", "--forks", "1"], ["Machine.Create", "Machine.List"], /stays: .*forbidden/],
  ["the measurement, about what it cannot remove", ["src/live/lineage.ts", "--out", "OUT", "--forks", "1"], ["Machine.Create", "Disk.Remove"], /stays: dsk_\w+: .*forbidden/],
  ["a live run, and what it keeps", ["src/live/main.ts", "--out", "OUT"], ["Network.Create", "Point.List"], /FAILED .*forbidden/],
  ["a program that catches nothing", ["scripts/random.ts", "OUT"], ["Network.Create"], /forbidden/],
  ["the cleaning, where it lists", ["scripts/clean.ts"], ["Machine.List"], /forbidden/],
];
for (const [what, program, refuses, says] of programs) test(`LI6: no key in the output of ${what}`, { timeout: 90_000 }, async () => {
  const played = await play(program, refuses);
  assertClean(played, refuses);
  assert.match(played.all, says, "it still says what went wrong");
  assert.equal(played.code, 1, "it ended by itself, and as failed");
});

test("LI6: no key in what the command line says of a refusal", async () => {
  const { all, code } = await play(["src/cli.ts", "report", "nightly"], [], { FORKEX_SERVICE: await address });
  assertNoKey(all, "printed");
  assert.match(all, /answered 403/);
  assert.equal(code, 2);
});

test("LI6: the clean text has the key in none of its forms, and keeps the rest", async () => {
  const { cleanText, cleanError } = await import("../src/lineage/clean-text.ts");
  const before = process.env["VIRTAX_API_KEY"], odd = "vx/key+with\nmore 1234";
  process.env["VIRTAX_API_KEY"] = odd;
  try {
    for (const form of [odd, JSON.stringify(odd), encodeURIComponent(odd), Buffer.from(odd).toString("hex"), Buffer.from(odd).toString("base64"), "vx-key-with-more-1234", "VX-KEY-WITH-MORE-1234"]) {
      assert.doesNotMatch(cleanText(new Error(`"Bearer ${form}" is no header`)), /vx|1234|more|767[89]|dngv/i, form);
    }
    for (const form of ["vx-key-with-more-1234", "VX-KEY-WITH-MORE-1234"]) assert.equal(cleanText(new Error(`the key ${form} is not valid`)), "Error: the key [key] is not valid");
    assert.equal(cleanText(new Error("Bearer another-one was refused")), "Error: Bearer [key] was refused");
    assert.equal(cleanText(new Error("refused-bearer-another-one")), "Error: refused-Bearer [key]");
    assert.equal(cleanText(new Error("still in use")), "Error: still in use");
    process.env["VIRTAX_API_KEY"] = "--";
    assert.equal(cleanText(new Error("still in use")), "Error: still in use", "a key without a letter or digit hides nothing else");
    process.env["VIRTAX_API_KEY"] = odd;
    const thrown = cleanError(Object.assign(new Error(odd, { cause: odd }), { failure: { class: "forbidden", code: "refused", message: odd } }));
    assert.deepEqual([thrown.message, thrown.cause], ["Virtax refused or failed: forbidden, refused", undefined]);
    assert.equal(cleanText(Object.create(null)), "something that has no text");
  } finally {
    if (before === undefined) delete process.env["VIRTAX_API_KEY"];
    else process.env["VIRTAX_API_KEY"] = before;
  }
});

test("LI6: a code that Virtax's package made of the message is not told", async () => {
  const { cleanText } = await import("../src/lineage/clean-text.ts");
  const told = (failure: object): string => cleanText(Object.assign(new Error("no matter"), { failure }));
  assert.equal(told({ class: "forbidden", code: "refused-another-secret-1", proposed: true }), "Virtax refused or failed: forbidden");
  assert.equal(told({ class: "conflict", code: "disk-in-use" }), "Virtax refused or failed: conflict, disk-in-use", "one that the package knows");
  assert.equal(told({ class: "unavailable", code: "data-loss", proposed: true }), "Virtax refused or failed: unavailable, data-loss", "the name of a gRPC status");
});

test("the measurement's source machines go on running, with what the image runs by default behind their command", { timeout: 60_000 }, async () => {
  const { ran } = await play(["src/live/lineage.ts", "--out", "OUT", "--forks", "1"], ["Machine.Capture"]);
  const commands = ran.filter((one) => one !== null);
  assert.equal(commands.length, 2, "control: two sources were made");
  for (const [program, ...args] of commands) {
    const child = spawn(program!, [...args, "node"], { stdio: "ignore", detached: true });
    const ended = await Promise.race([new Promise<string>((resolve) => { child.once("exit", (code) => resolve(`exited ${code}`)); }), new Promise<string>((resolve) => setTimeout(resolve, 500, "runs"))]);
    if (ended === "runs") process.kill(-child.pid!, "SIGKILL");
    assert.equal(ended, "runs", [program, ...args].join(" "));
  }
});
