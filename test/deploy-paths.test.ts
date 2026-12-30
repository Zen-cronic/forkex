// U10, after the review that followed the landing: scripts/deploy and scripts/one-host work in the folder that a path names for the
// file system, a blank address is none, and a refused block still tells of a service in the way. As in deploy.test.ts, the scripts
// run whole, on clusters that are only folders, with stand-ins for all that they call.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "forkex-paths-")));
after(() => rmSync(scratch, { recursive: true, force: true }));
const repo = join(import.meta.dirname, ".."), bin = join(scratch, "bin"), temporary = join(scratch, "tmp");
for (const folder of [bin, temporary]) mkdirSync(folder);
const standIn = (path: string, body: string): void => writeFileSync(path, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
/** Each call is noted with the folder it was made in. */
const noted = 'echo "$(basename "$0") in $(pwd -P)" >>"$CALLS"';
standIn(join(bin, "npm"), `${noted}; mkdir -p dist; echo "// built" >dist/service.mjs`);
standIn(join(bin, "crane"), noted);
standIn(join(bin, "sudo"), `${noted}; exit 1`);
// The service answers with the version that was uploaded last. It can't be reached for anything else.
standIn(join(bin, "curl"), `${noted}; ` + String.raw`case "$*" in */v2/) ;; */healthz) sed -n 's/^config = .*version = "\([0-9a-f]*\)".*/\1/p' "$FILE" ;; *) exit 1 ;; esac`);
standIn(join(bin, "node"), `exec '${process.execPath}' "$@"`);

const address = "10.64.255.201", base = '[cluster]\nat = "192.0.2.10"\n', begin = "# forkex begin\n", end = "# forkex end\n";
const block = (name: string, at: string, port: number): string => `[[cluster.host_services]]\nname = "${name}"\nat = "${at}"\nconfig = { port = ${port} }\n`;

let made = 0;
/** A folder with a copy of the repository in "forkex", and "work/current", a link to "srv/blue/release". */
const place = () => {
  const above = join(scratch, `case-${++made}`), root = join(above, "forkex"), home = join(above, "home"), calls = join(above, "calls");
  for (const folder of [root, home, join(above, "work"), join(above, "srv/blue/release")]) mkdirSync(folder, { recursive: true });
  symlinkSync(join(above, "srv/blue/release"), join(above, "work/current"));
  cpSync(join(repo, "scripts"), join(root, "scripts"), { recursive: true });
  for (const name of ["src", "node_modules", "package.json"]) symlinkSync(join(repo, name), join(root, name));
  return {
    above, root,
    cluster: (name: string, configuration = base): string => {
      mkdirSync(join(above, name), { recursive: true });
      standIn(join(above, name, "virtax-install"), noted);
      writeFileSync(join(above, name, "cluster.toml"), configuration);
      return join(above, name, "cluster.toml");
    },
    calls: () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []),
    deploy: (directory: string, file: string, { script = join(root, "scripts/deploy"), cwd = above, more = {} } = {}) => spawnSync("/bin/bash", [script, directory], {
      cwd, encoding: "utf8", timeout: 30_000,
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, TMPDIR: temporary, USER: "nobody", FILE: file, CALLS: calls, ...more },
    }),
  };
};
const forkex = /^name = "forkex"$/m;

for (const named of ["work/current/../cluster", "/work/current/../cluster"]) {
  test(`deploy uses the folder that the file system finds after a link and "..", named ${named.startsWith("/") ? "in full" : "from here"} (U10)`, () => {
    const { above, cluster, calls, deploy } = place(), other = cluster("work/cluster"), meant = cluster("srv/blue/cluster");
    const { status, stderr } = deploy(named.startsWith("/") ? above + named : named, meant);
    assert.ok(readFileSync(other, "utf8") === base, "the other configuration was changed");
    assert.equal(status, 0, stderr);
    assert.match(readFileSync(meant, "utf8"), forkex);
    assert.deepEqual(calls().filter((call) => call.startsWith("virtax-install")), [`virtax-install in ${join(above, "srv/blue/cluster")}`]);
  });
}

test("deploy builds the repository that it is in when it is called through a link to its folder (U10)", () => {
  const { above, root, cluster, calls, deploy } = place(), file = cluster("cluster");
  symlinkSync(join(root, "scripts"), join(above, "work/scripts"));
  // What is beside the link looks like a repository too.
  mkdirSync(join(above, "work/src/core"), { recursive: true });
  writeFileSync(join(above, "work/src/core/ledger.ts"), "export const schema = 99;\n");
  const { status, stderr } = deploy("cluster", file, { script: join(above, "work/scripts/deploy") });
  assert.equal(status, 0, stderr);
  assert.ok(calls().includes(`npm in ${root}`), "it built in another folder");
  assert.doesNotMatch(readFileSync(file, "utf8"), /ledger-99/);
});

test("deploy finds the repository and the cluster whatever CDPATH says (U10)", () => {
  const { above, root, cluster, calls, deploy } = place(), meant = cluster("forkex/cluster"), other = cluster("elsewhere/cluster");
  const { status, stderr } = deploy("cluster", meant, { script: "scripts/deploy", cwd: root, more: { CDPATH: `${join(above, "elsewhere")}:${root}` } });
  assert.equal(status, 0, stderr);
  assert.match(readFileSync(meant, "utf8"), forkex);
  assert.ok(readFileSync(other, "utf8") === base, "the other configuration was changed");
  assert.ok(calls().includes(`npm in ${root}`));
});

for (const blank of ['""', '"  "', '"\\t"']) {
  test(`deploy passes over a blank address of the cluster, ${blank}, and refuses when there is no other (U10)`, () => {
    const { cluster, calls, deploy } = place(), nodes = `[cluster]\nat = ${blank}\n\n[[control]]\nname = "ctl-0"\nat = ${blank}\n`;
    const none = cluster("none", nodes), refused = deploy("none", none);
    assert.equal(refused.status, 1, refused.stderr);
    assert.match(refused.stderr, /address/);
    assert.ok(refused.stderr.includes(none), "it did not name the file");
    assert.ok(readFileSync(none, "utf8") === nodes, "the configuration was changed");
    assert.deepEqual(calls(), []);
    const some = cluster("some", `${nodes}\n[[control]]\nname = "ctl-1"\nat = "192.0.2.11"\n`), { status, stderr } = deploy("some", some);
    assert.equal(status, 0, stderr);
    assert.match(readFileSync(some, "utf8"), /^image = "192\.0\.2\.11:5000\/forkex:/m);
  });
}

test("deploy tells of a service with Forkex's address and port also when that stands between the lines around its block (U10)", () => {
  const { cluster, calls, deploy } = place(), configuration = base + begin + block("forkex", address, 4318) + block("call-ledger", address, 4318) + end;
  const file = cluster("cluster", configuration), { status, stderr } = deploy("cluster", file);
  assert.equal(status, 1, stderr);
  for (const part of [file, "# forkex begin", "call-ledger", `${address}:4318`, "give call-ledger another address"]) assert.ok(stderr.includes(part), `it did not say ${part}: ${stderr}`);
  assert.doesNotMatch(stderr, /give forkex|forkex is in/);
  assert.ok(readFileSync(file, "utf8") === configuration, "the configuration was changed");
  assert.deepEqual(calls(), []);
});

test("deploy says nothing of an address when the service between the lines has another (U10)", () => {
  const { cluster, deploy } = place(), file = cluster("cluster", base + begin + block("forkex", address, 4318) + block("call-ledger", "10.64.255.202", 4318) + end);
  const { status, stderr } = deploy("cluster", file);
  assert.equal(status, 1, stderr);
  assert.ok(stderr.includes("call-ledger") && !stderr.includes("another address"), stderr);
});

/** Runs scripts/one-host up to its first download, and tells the folder that it had come to. */
const oneHost = (above: string, directory: string, more = {}): string => {
  const tools = join(above, "tools"), kvm = join(above, "kvm"), copy = join(above, "one-host");
  mkdirSync(tools);
  writeFileSync(kvm, "");
  for (const [name, body] of Object.entries({ uname: "echo 7.0.0", sudo: "exit 0", df: `echo Avail; echo ${2 ** 40}`, curl: 'echo "it came to $(pwd -P)" >&2; exit 1' })) standIn(join(tools, name), body);
  // No stand-in can hide a device, so the copy that runs looks for a file instead.
  writeFileSync(copy, readFileSync(join(repo, "scripts/one-host"), "utf8").replaceAll("/dev/kvm", kvm));
  return spawnSync("/bin/bash", [copy, directory], { cwd: above, encoding: "utf8", timeout: 30_000, env: { PATH: `${tools}:/usr/bin:/bin`, HOME: join(above, "home"), USER: "nobody", ...more } }).stderr.trim();
};
test('one-host installs in the folder that it made, also after a link and ".." (U10)', () => {
  const { above, cluster } = place();
  cluster("work/cluster");
  assert.equal(oneHost(above, "work/current/../cluster"), `it came to ${join(above, "srv/blue/cluster")}`);
});
test("one-host installs in the folder that it made, whatever CDPATH says (U10)", () => {
  const { above, cluster } = place();
  cluster("elsewhere/cluster");
  assert.equal(oneHost(above, "cluster", { CDPATH: join(above, "elsewhere") }), `it came to ${join(above, "cluster")}`);
});
