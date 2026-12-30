// U10: what scripts/deploy does when the cluster's configuration already has host services. It runs whole, on a cluster that
// is only a folder, with stand-ins for the build, the registry, the installer and the network. Each notes that it was called.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scratch = mkdtempSync(join(tmpdir(), "forkex-deploy-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const repo = join(import.meta.dirname, ".."), bin = join(scratch, "bin"), temporary = join(scratch, "tmp");
for (const folder of [bin, temporary]) mkdirSync(folder);
const standIn = (path: string, body: string): void => writeFileSync(path, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
const noted = 'echo "$(basename "$0") $*" >>"$CALLS"';
standIn(join(bin, "npm"), `${noted}; mkdir -p dist; echo "// $BUILD" >dist/service.mjs`);
standIn(join(bin, "crane"), noted);
standIn(join(bin, "sudo"), `${noted}; exit 1`);
// The registry is up, and the service tells the version that the configuration gives it. Nothing else can be reached.
standIn(join(bin, "curl"), String.raw`case "$*" in */v2/) ;; */healthz) sed -n 's/^config = .*version = "\([0-9a-f]*\)".*/\1/p' "$CLUSTER/cluster.toml" ;; *) exit 1 ;; esac`);
// The script puts a copy of node in the image. This one is small.
standIn(join(bin, "node"), `exec '${process.execPath}' "$@"`);

const address = "10.64.255.201", port = 4318, theirs = "call-ledger";
const base = `[cluster]
ssh = "operator@192.0.2.10"
at = "192.0.2.10"

[[control]]
name = "ctl-0"

[[worker]]
name = "worker-0"
`;
const service = (name: string, at = address, on = port): string => `
[[cluster.host_services]]
name = "${name}"
at = "${at}"
image = "192.0.2.10:5000/${name}:1f2e3d4c5b6a"
command = ["/${name}/run"]
config = { port = ${on}, database = "/var/lib/${name}/calls.sqlite" }
`;

/** A cluster's folder and a copy of what the script needs of this repository, so that a build leaves nothing here. */
let made = 0;
const clusterWith = (configuration: string) => {
  const own = join(scratch, `case-${++made}`), folder = join(own, "cluster"), root = join(own, "forkex"), home = join(own, "home"), calls = join(own, "calls");
  for (const each of [folder, root, home]) mkdirSync(each, { recursive: true });
  cpSync(join(repo, "scripts"), join(root, "scripts"), { recursive: true });
  for (const name of ["src", "node_modules", "package.json"]) symlinkSync(join(repo, name), join(root, name));
  const file = join(folder, "cluster.toml");
  writeFileSync(file, configuration);
  standIn(join(folder, "virtax-install"), noted);
  return {
    file,
    configuration: () => readFileSync(file, "utf8"),
    calls: () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []),
    /** Every file of the cluster, the repository's copy and the home folder, with what is in it. */
    files: () => Object.fromEntries([folder, root, home].flatMap((top) => readdirSync(top, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).map((path) => [path, readFileSync(path, "utf8")]))),
    deploy: (build = "one") => {
      const { status, stdout, stderr } = spawnSync("bash", [join(root, "scripts/deploy"), folder], {
        encoding: "utf8", timeout: 30_000,
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, TMPDIR: temporary, USER: "nobody", CLUSTER: folder, CALLS: calls, BUILD: build },
      });
      return { status, said: `${stdout}${stderr}`.trim() };
    },
  };
};
const assertDeployed = ({ status, said }: { status: number | null; said: string }): void => assert.equal(status, 0, `it ended with ${status}: ${said.slice(0, 200)}`);
const blocksNamed = (name: string, configuration: string): number => configuration.split("\n").filter((line) => line === `name = "${name}"`).length;

const taken: [string, string][] = [
  ["written as Forkex writes its own", base + service(theirs)],
  ["after a service at another address", base + service("metadata", "10.64.255.200", 8080) + service(theirs)],
  ["before other tables", service(theirs).trimStart() + "\n" + base],
  ["with its settings in a table of their own", `${base}
[[cluster.host_services]]
name = "${theirs}"
at = "${address}"
image = "192.0.2.10:5000/${theirs}:1f2e3d4c5b6a"

[cluster.host_services.config]
port = ${port}
`],
  ["with its keys in another order, other quotes and comments", `${base}
[[cluster.host_services]] # counts calls
config = { database = "/var/lib/calls.sqlite", port = ${port} }
image = '192.0.2.10:5000/${theirs}:1f2e3d4c5b6a'
at    = '${address}'   # fixed
name  = '${theirs}'
`],
];
for (const [how, configuration] of taken) {
  test(`deploy refuses when another service has Forkex's address and port: ${how} (U10)`, () => {
    const { status, said } = clusterWith(configuration).deploy();
    assert.notEqual(status, 0, "it went on, and ended with 0");
    assert.ok(said.includes(theirs), "it did not name the service");
  });
}

test("the refusal names the service, the address and the file (U10)", () => {
  const cluster = clusterWith(base + service("metadata", "10.64.255.200", 8080) + service(theirs)), { said } = cluster.deploy();
  for (const part of [theirs, address, cluster.file]) assert.ok(said.includes(part), `it did not name ${part}`);
  assert.ok(!said.includes("metadata"), "it named a service that is not in the way");
});

test("the refusal says to remove the block or to choose another address (U10)", () => {
  const { said } = clusterWith(base + service(theirs)).deploy();
  assert.ok(/\bremove\b/i.test(said), "it did not say to remove the block");
  assert.ok(/\b(another|other|different) address\b/i.test(said), "it did not say to choose another address");
});

test("a refused deployment changes no file, and builds, uploads and installs nothing (U10)", () => {
  const cluster = clusterWith(base + service(theirs)), before = cluster.files();
  cluster.deploy();
  assert.deepEqual(cluster.calls(), []);
  assert.deepEqual(Object.keys(cluster.files()), Object.keys(before));
  assert.ok(Object.entries(cluster.files()).every(([path, text]) => before[path] === text), "a file was changed");
});

test("deploy refuses when Forkex's own block is there as well, and leaves both blocks as they are (U10)", () => {
  const cluster = clusterWith(base);
  assertDeployed(cluster.deploy());
  writeFileSync(cluster.file, cluster.configuration() + service(theirs));
  const before = cluster.configuration(), { status } = cluster.deploy("two");
  assert.notEqual(status, 0, "it went on, and ended with 0");
  assert.ok(cluster.configuration() === before, "the configuration was changed");
});

test("deploy goes on once the block in the way is removed (U10)", () => {
  const cluster = clusterWith(base + service(theirs));
  assert.notEqual(cluster.deploy().status, 0, "it went on, and ended with 0");
  writeFileSync(cluster.file, base);
  assertDeployed(cluster.deploy());
  assert.equal(blocksNamed("forkex", cluster.configuration()), 1);
});

test("a second deployment replaces Forkex's own block and nothing else (U10)", () => {
  const cluster = clusterWith(base);
  assertDeployed(cluster.deploy("one"));
  const first = cluster.configuration();
  assertDeployed(cluster.deploy("two"));
  const second = cluster.configuration(), untagged = (text: string): string => text.replaceAll(/\b[0-9a-f]{12}\b/g, "TAG");
  assert.ok(first.startsWith(base) && blocksNamed("forkex", first) === 1, "the first deployment did not add one block");
  assert.notEqual(second, first);
  assert.equal(untagged(second), untagged(first));
  assert.equal(cluster.calls().filter((call) => call === "virtax-install up cluster.toml").length, 2);
});

const free: [string, string][] = [
  ["a service at another address with the same port", service(theirs, "10.64.255.202")],
  ["a service at the same address with another port", service(theirs, address, 8080)],
  ["a block that is commented out", service(theirs).replaceAll(/^(?=.)/gm, "# ")],
];
for (const [what, block] of free) {
  test(`deploy goes on beside ${what}, and leaves it there (U10, derived)`, () => {
    const cluster = clusterWith(base + block);
    assertDeployed(cluster.deploy());
    assert.ok(cluster.configuration().startsWith(base + block), "what was there has changed");
    assert.equal(blocksNamed("forkex", cluster.configuration()), 1);
  });
}
