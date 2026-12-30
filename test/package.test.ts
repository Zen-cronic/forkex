// D18: what `npm pack` gives, installed into an empty project and used there with plain Node.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("..", import.meta.url));
const modules = realpathSync(join(repo, "node_modules"));
const work = mkdtempSync(join(tmpdir(), "forkex-package-"));
after(() => rmSync(work, { recursive: true, force: true }));

const run = (command: string, args: string[], cwd: string): Promise<{ code: number | null; all: string }> => new Promise((resolve) => {
  // Offline, and without what an outer `npm test` puts in the environment.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toLowerCase().startsWith("npm_")));
  const child = execFile(command, args, { cwd, timeout: 60_000, env: { ...env, npm_config_offline: "true", npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false" } },
    (_error, out, err) => resolve({ code: child.exitCode, all: out + err }));
});
const brief = (all: string): string => all.trim().split("\n").slice(-5).join("\n").slice(0, 600);

interface Manifest {
  dependencies?: Record<string, string>; peerDependencies?: Record<string, string>; peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  bin?: string | Record<string, string>;
}

/** Puts the repository's own copy of a package into the project. */
function lend(project: string, name: string): void {
  const at = join(project, "node_modules", name);
  if (existsSync(at)) return;
  mkdirSync(dirname(at), { recursive: true });
  symlinkSync(join(modules, name), at);
}

/** Packs a copy of the repository that has never been built, so a tarball cannot lean on what an earlier build left. */
const packing = (async (): Promise<{ tarball: string; files: string[] }> => {
  const source = join(work, "source"), out = join(work, "out");
  const left = new Set([".git", "node_modules", "dist"]);
  cpSync(repo, source, { recursive: true, filter: (path) => dirname(path) !== dirname(join(repo, "x")) || !left.has(basename(path)) });
  symlinkSync(modules, join(source, "node_modules"));
  mkdirSync(out);
  const packed = await run("npm", ["pack", "--pack-destination", out], source);
  assert.equal(packed.code, 0, `npm pack failed: ${brief(packed.all)}`);
  const tarball = join(out, readdirSync(out).find((name) => name.endsWith(".tgz"))!);
  const listed = await run("tar", ["-tzf", tarball], out);
  return { tarball, files: listed.all.trim().split("\n") };
})();
packing.catch(() => {});

const installing = (async (): Promise<{ project: string; manifest: Manifest }> => {
  const { tarball } = await packing;
  const project = join(work, "project");
  mkdirSync(project);
  writeFileSync(join(project, "package.json"), JSON.stringify({ name: "empty", version: "1.0.0", private: true, type: "module" }));
  const home = join(project, "node_modules", "forkex");
  const manifest = (): Manifest => JSON.parse(readFileSync(join(home, "package.json"), "utf8")) as Manifest;
  const installed = await run("npm", ["install", "--offline", "--ignore-scripts", tarball], project);
  if (installed.code !== 0) {
    // npm's cache does not have every dependency. Unpack the tarball, and lend it the repository's own copies.
    assert.match(installed.all, /ENOTCACHED|cache mode is 'only-if-cached'/, `npm install failed: ${brief(installed.all)}`);
    rmSync(join(project, "node_modules"), { recursive: true, force: true });
    mkdirSync(home, { recursive: true });
    const unpacked = await run("tar", ["-xzf", tarball, "-C", home, "--strip-components=1"], project);
    assert.equal(unpacked.code, 0, brief(unpacked.all));
    for (const name of Object.keys(manifest().dependencies ?? {})) lend(project, name);
    const { bin } = manifest();
    mkdirSync(join(project, "node_modules", ".bin"));
    for (const [name, path] of Object.entries(typeof bin === "string" ? { forkex: bin } : bin ?? {})) {
      chmodSync(join(home, path), 0o755);
      symlinkSync(join("..", "forkex", path), join(project, "node_modules", ".bin", name));
    }
  }
  return { project, manifest: manifest() };
})();
installing.catch(() => {});

test("D18: the tarball has no test, evidence, script or live experiment", async () => {
  const { files } = await packing;
  assert.deepEqual(files.filter((file) => /(^|\/)(tests?|evidence|scripts|live)\/|\.test\./.test(file)), []);
  assert.ok(files.some((file) => file.endsWith(".d.ts")), "it has type declarations");
});

test("D18: virtax is an optional peer dependency, and nothing else asks for it", async () => {
  const { manifest } = await installing;
  assert.ok(manifest.peerDependencies?.["virtax"]);
  assert.equal(manifest.peerDependenciesMeta?.["virtax"]?.optional, true);
  assert.equal(manifest.dependencies?.["virtax"], undefined);
});

test("D18: plain Node imports forkex without virtax, and forkex/virtax beside it", async () => {
  const { project } = await installing;
  assert.ok(!existsSync(join(project, "node_modules", "virtax")), "control: virtax is not there");
  writeFileSync(join(project, "client.js"), `import { Forkex } from "forkex";\nnew Forkex({ url: "http://127.0.0.1:9", run: "r" });\nconsole.log("made", typeof Forkex.prototype.operation);\n`);
  const client = await run(process.execPath, ["client.js"], project);
  assert.equal(client.code, 0, brief(client.all));
  assert.match(client.all, /made function/);

  lend(project, "virtax");
  writeFileSync(join(project, "run.js"), `import { Run } from "forkex/virtax";\nconsole.log(JSON.stringify(new Run({}, { run: "r" }).labels));\n`);
  const orchestrator = await run(process.execPath, ["run.js"], project);
  assert.equal(orchestrator.code, 0, brief(orchestrator.all));
  assert.match(orchestrator.all, /\{"forkex\.run":"r"\}/);
});

test("D18: both entries have type declarations that say something", async () => {
  const { project } = await installing;
  lend(project, "virtax");
  lend(project, "@types/node");
  // Each expected error is one only if the types are there: with `any` in their place, tsc complains that it is unused.
  writeFileSync(join(project, "types.ts"), `import { Forkex } from "forkex";
import { Run } from "forkex/virtax";
import type { Client, OciMachine } from "virtax";
export async function use(client: Client, machine: OciMachine): Promise<string> {
  const answer: string = await new Forkex({ url: "", run: "r" }).operation("chat", async () => "text");
  const run = new Run(client, { run: "r" });
  const { machines } = await run.fork(machine, 2, { name: "n", labels: { team: "review" } });
  const { verdict } = await run.report();
  // @ts-expect-error a run needs a name
  new Forkex({ url: "" });
  // @ts-expect-error a count is a number
  await run.fork(machine, "2");
  // @ts-expect-error a machine is not a number
  const wrong: number = machines[0]!;
  // @ts-expect-error a verdict is one of two words
  const other: "PERHAPS" = verdict;
  return answer + wrong + other;
}
`);
  writeFileSync(join(project, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "es2024", module: "nodenext", moduleResolution: "nodenext", strict: true, noEmit: true, skipLibCheck: true, types: ["node"] }, files: ["types.ts"] }));
  const checked = await run(process.execPath, [join(modules, "typescript", "bin", "tsc"), "-p", "."], project);
  assert.equal(checked.code, 0, brief(checked.all));
});

test("F10, F11, F15: the types of a saved point, a rollback and the machines in a report are there", async () => {
  const { project } = await installing;
  lend(project, "virtax");
  lend(project, "@types/node");
  writeFileSync(join(project, "rollback.ts"), `import { Run, type Saved } from "forkex/virtax";
import type { Client, OciMachine } from "virtax";
export async function use(client: Client, machine: OciMachine): Promise<string | null> {
  const run = new Run(client, { run: "r" });
  const saved: Saved = await run.point(machine, { name: "n", labels: { team: "review" } });
  const at: number = saved.at;
  const of: string = saved.point.of;
  const replacement: OciMachine = await run.rollback(machine, JSON.parse(JSON.stringify(saved)) as Saved, { name: "n", labels: { team: "review" } });
  const { machines } = await run.report();
  const replaced: string | null = machines[0]!.replaces;
  // @ts-expect-error a rollback needs a saved point
  await run.rollback(machine);
  // @ts-expect-error a time is a number
  const wrong: string = saved.at;
  return at + of + replacement.id + replaced + wrong;
}
`);
  writeFileSync(join(project, "tsconfig.rollback.json"), JSON.stringify({ compilerOptions: { target: "es2024", module: "nodenext", moduleResolution: "nodenext", strict: true, noEmit: true, skipLibCheck: true, types: ["node"] }, files: ["rollback.ts"] }));
  const checked = await run(process.execPath, [join(modules, "typescript", "bin", "tsc"), "-p", "tsconfig.rollback.json"], project);
  assert.equal(checked.code, 0, brief(checked.all));
});

test("D18: npx forkex prints its usage and exits 2", async () => {
  const { project } = await installing;
  const { code, all } = await run("npx", ["--no", "forkex"], project);
  assert.equal(code, 2, brief(all));
  assert.match(all, /forkex report/);
  assert.match(all, /forkex traces/);
});

test("LI1: the installed forkex watch exits 2 without a key, and names the variable", async () => {
  const { project } = await installing;
  lend(project, "virtax");
  // The address is no cluster, and a key of whoever runs this is taken away.
  const { code, all } = await run("env", ["-u", "VIRTAX_API_KEY", "VIRTAX_API=cluster.invalid", "npx", "--no", "forkex", "watch"], project);
  assert.equal(code, 2, brief(all));
  assert.match(all, /VIRTAX_API_KEY/);
});

test("LI1: the installed forkex watch has all it needs to follow a cluster", { timeout: 60_000 }, async () => {
  const { project } = await installing;
  lend(project, "virtax");
  const onlyFake = new URL("only-fake.ts", import.meta.url).href;
  // Virtax's fake control plane answers in its own process only. This one ends the command once it has named the machine.
  writeFileSync(join(project, "cluster.mjs"), `import { connect } from "virtax";
import { control } from "virtax/testing";
import { allow } from "${onlyFake}";
const plane = await control();
allow(plane.server.port);
plane.state.controls[0].at = "control.invalid";
process.env.VIRTAX_API = "127.0.0.1:" + plane.server.port;
process.env.VIRTAX_API_KEY = "a-test-key";
let made = "none", out = "";
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (text, ...more) => { out += text; if (out.includes(made + " ")) setTimeout(() => process.exit(7), 50); return write(text, ...more); };
setTimeout(() => process.exit(8), 20_000).unref();
(async () => {
  while (plane.state.listeners.size === 0) await new Promise((resolve) => setTimeout(resolve, 20));
  const client = await connect({ endpoint: process.env.VIRTAX_API, apiKey: "another-key" });
  const disk = await client.disk.create({ size: 2 ** 30 }, { wait: true });
  plane.state.machines.set = function (id, machine) { made = id; return Map.prototype.set.call(this, id, machine); };
  await client.machine.create({ from: { kind: "oci", disk: disk.id }, command: ["node"], cpus: 1, memory: 2 ** 28 });
})();
`);
  const { code, all } = await run(process.execPath, ["--no-warnings", "--import", onlyFake, "--import", "./cluster.mjs", "node_modules/forkex/dist/lib/cli.js", "watch"], project);
  assert.equal(code, 7, `it named no machine: ${brief(all)}`);
  assert.match(all, /^mch_\S+ (unknown|made anew)/m);
});
