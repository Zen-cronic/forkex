// U10: a folder's name is only ever a folder's name, an address that is no text is none, and neither script goes on after a step
// that failed. scripts/deploy and scripts/one-host run whole, with stand-ins for all that they call, as in deploy-paths.test.ts.
// At the end: scripts/deploy does not say that all is well while a worker takes no machines.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "forkex-arguments-")));
after(() => rmSync(scratch, { recursive: true, force: true }));
const repo = join(import.meta.dirname, "..");
/** Each call is noted with the folder it was made in. */
const noted = 'echo "$(basename "$0") $* in $(pwd -P)" >>"$CALLS"';
const forDeploy = {
  npm: `${noted}; mkdir -p dist; echo "// built" >dist/service.mjs`, crane: noted, sudo: `${noted}; exit 1`, node: `exec '${process.execPath}' "$@"`,
  curl: `${noted}; ` + String.raw`case "$*" in */v2/) ;; */healthz) sed -n 's/^config = .*version = "\([0-9a-f]*\)".*/\1/p' "$FILE" ;; *) exit 1 ;; esac`,
};
const forOneHost = {
  uname: "echo 7.0.0", sudo: "exit 0", df: `echo Avail; echo ${2 ** 40}`, ip: 'echo "1.1.1.1 via 192.0.2.1 dev eth0 src 192.0.2.10 uid 0"',
  // Each file that it gets, named after -o, is a program that notes its call.
  curl: `${noted}; printf '%s\\n' '#!/bin/bash' '${noted}' >"$5"`,
  sha256sum: "exit 0", tar: `${noted}; echo vx >vx`, ssh: noted, "ssh-keygen": `${noted}; echo key >"$HOME/.ssh/id_ed25519.pub"`,
};

const base = '[cluster]\nat = "192.0.2.10"\n', forkex = /^name = "forkex"$/m;
let made = 0;
/** A folder to stand in, with a home folder, a copy of the repository and what the scripts call. */
const place = (standIns: Record<string, string>) => {
  const above = join(scratch, `case-${++made}`), here = join(above, "here"), home = join(above, "home"), root = join(above, "forkex"), bin = join(above, "bin"), temporary = join(above, "tmp"), calls = join(above, "calls"), kvm = join(above, "kvm");
  for (const folder of [here, home, root, bin, temporary]) mkdirSync(folder, { recursive: true });
  const standIn = (path: string, body: string): void => writeFileSync(path, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  for (const [name, body] of Object.entries(standIns)) standIn(join(bin, name), body);
  cpSync(join(repo, "scripts"), join(root, "scripts"), { recursive: true });
  for (const name of ["src", "node_modules", "package.json"]) symlinkSync(join(repo, name), join(root, name));
  // No stand-in can hide a device, so the copy that runs looks for a file instead.
  writeFileSync(kvm, "");
  writeFileSync(join(root, "scripts/one-host"), readFileSync(join(repo, "scripts/one-host"), "utf8").replaceAll("/dev/kvm", kvm));
  return {
    above, here, home, root,
    cluster: (folder: string, configuration = base): string => {
      mkdirSync(folder, { recursive: true });
      standIn(join(folder, "virtax-install"), noted);
      writeFileSync(join(folder, "cluster.toml"), configuration);
      return join(folder, "cluster.toml");
    },
    calls: () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []),
    run: (script: "deploy" | "one-host", directory: string, more: Record<string, string> = {}) => spawnSync("/bin/bash", [join(root, "scripts", script), directory], {
      cwd: here, encoding: "utf8", timeout: 30_000,
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, TMPDIR: temporary, USER: "nobody", CALLS: calls, ...more },
    }),
  };
};
const madeBy = (calls: string[], program: string): string[] => calls.filter((call) => call.startsWith(`${program} `));

for (const [what, name, more] of [
  ["can't be made", "file/cluster", {}],
  // A mkdir that says that all is well, and makes nothing.
  ["can't be entered", "cluster", { mkdir: "exit 0" }],
] as const) {
  test(`one-host fetches and installs nothing, and says so, when its folder ${what} (U10)`, () => {
    const { here, calls, run } = place({ ...forOneHost, ...more });
    writeFileSync(join(here, "file"), "");
    const { status, stderr } = run("one-host", name);
    assert.deepEqual(calls(), []);
    assert.deepEqual(readdirSync(here), ["file"]);
    assert.equal(status, 1, stderr);
    assert.match(stderr, /^BLOCKED: .*cluster.*nothing was fetched or installed/m);
  });
}

for (const name of ["-P", "-", "-x", "--"]) {
  test(`deploy takes ${name} for the name of a folder (U10)`, () => {
    const { above, here, home, cluster, calls, run } = place(forDeploy), others = [cluster(home), cluster(join(home, "virtax-one")), cluster(join(above, "before"))], meant = cluster(join(here, name));
    const { status, stderr } = run("deploy", name, { FILE: meant, OLDPWD: join(above, "before") });
    for (const other of others) assert.ok(readFileSync(other, "utf8") === base, `${other} was changed`);
    assert.equal(status, 0, stderr);
    assert.match(readFileSync(meant, "utf8"), forkex);
    assert.deepEqual(madeBy(calls(), "virtax-install"), [`virtax-install up cluster.toml in ${join(here, name)}`]);
  });

  test(`one-host takes ${name} for the name of a folder (U10)`, () => {
    const { above, here, home, calls, run } = place(forOneHost);
    mkdirSync(join(above, "before"));
    const { status, stderr } = run("one-host", name, { OLDPWD: join(above, "before") });
    assert.equal(status, 0, stderr);
    assert.deepEqual(madeBy(calls(), "virtax-install"), [`virtax-install up cluster.toml in ${join(here, name)}`]);
    assert.deepEqual([readdirSync(here), readdirSync(home), readdirSync(join(above, "before"))], [[name], [".local"], []]);
  });
}

test("one-host takes the user's name for no option of ssh (U10)", () => {
  const { calls, run } = place(forOneHost), { status, stderr } = run("one-host", "cluster", { USER: "-v" });
  assert.equal(status, 0, stderr);
  assert.match(madeBy(calls(), "ssh")[0]!, / -- -v@192\.0\.2\.10 true /);
});

for (const at of ["[]", "{}", "5", "true", "2026-12-30", '["192.0.2.12"]']) {
  test(`deploy passes over an address that is no text, ${at}, and refuses when there is no other (U10)`, () => {
    const { here, cluster, calls, run } = place(forDeploy), nodes = `[cluster]\nat = ""\n\n[[control]]\nname = "ctl-0"\nat = ${at}\n`;
    const none = cluster(join(here, "none"), nodes), refused = run("deploy", "none", { FILE: none });
    assert.equal(refused.status, 1, refused.stderr);
    assert.ok(refused.stderr.includes(`${none} gives no address`), refused.stderr);
    assert.ok(readFileSync(none, "utf8") === nodes, "the configuration was changed");
    assert.deepEqual(calls(), []);
    const some = cluster(join(here, "some"), `${nodes}\n[[control]]\nname = "ctl-1"\nat = "192.0.2.11"\n`), { status, stderr } = run("deploy", "some", { FILE: some });
    assert.equal(status, 0, stderr);
    assert.match(readFileSync(some, "utf8"), /^image = "192\.0\.2\.11:5000\/forkex:/m);
  });
}

test("deploy uploads nothing when it can't enter the repository to build it (U10)", () => {
  // The repository goes away while the script asks for the registry. What lies in the folder it is called from is not its build.
  const { above, here, root, cluster, calls, run } = place({ ...forDeploy, curl: 'mv "$ROOT" "$ROOT-gone"' }), file = cluster(join(above, "cluster"));
  mkdirSync(join(here, "dist"));
  writeFileSync(join(here, "dist/service.mjs"), "// not Forkex\n");
  const { status } = run("deploy", "../cluster", { FILE: file, ROOT: root });
  assert.notEqual(status, 0);
  assert.deepEqual(calls(), []);
  assert.ok(readFileSync(file, "utf8") === base, "the configuration was changed");
});

test("deploy stops at once when it gets no folder for its work (U10)", () => {
  const { here, cluster, calls, run } = place({ ...forDeploy, mktemp: 'echo "no room" >&2; exit 1' }), file = cluster(join(here, "cluster"));
  const { status, stderr } = run("deploy", "cluster", { FILE: file });
  assert.notEqual(status, 0);
  assert.equal(stderr.trim(), "no room");
  assert.deepEqual(madeBy(calls(), "crane"), []);
  assert.ok(readFileSync(file, "utf8") === base, "the configuration was changed");
});

test("one-host installs no cluster when vx can't be unpacked (U10)", () => {
  const { calls, run } = place({ ...forOneHost, tar: `${noted}; exit 1` }), { status, stderr } = run("one-host", "cluster");
  assert.notEqual(status, 0, stderr);
  assert.deepEqual([madeBy(calls(), "ssh"), madeBy(calls(), "virtax-install")], [[], []]);
});

test("one-host makes no key when there can be no folder for it (U10)", () => {
  const { home, calls, run } = place({ ...forOneHost, ssh: `${noted}; exit 1` });
  writeFileSync(join(home, ".ssh"), "");
  assert.notEqual(run("one-host", "cluster").status, 0);
  assert.deepEqual([madeBy(calls(), "ssh-keygen"), madeBy(calls(), "ssh").length], [[], 1]);
});

test("one-host stops when it can't add its key to those that may sign in (U10)", () => {
  const { home, calls, run } = place({ ...forOneHost, ssh: `${noted}; exit 1` });
  mkdirSync(join(home, ".ssh/authorized_keys"), { recursive: true });
  assert.notEqual(run("one-host", "cluster").status, 0);
  assert.deepEqual([madeBy(calls(), "ssh-keygen").length, madeBy(calls(), "ssh").length], [1, 1]);
});

/** What "vx node list" prints in Virtax 0.1.26 (cli/src/cluster.rs, and its test cli/tests/cluster.rs). A cell with nothing to say is blank. */
const listing = (rows: string[][], headings = ["NAME", "KIND", "ARCHITECTURE", "ADDRESS", "MEMBERSHIP", "PLACEMENT", "HEALTH", "BUILD", "RULES"]): string => {
  const table = [headings, ...rows], wide = headings.map((_, column) => Math.max(...table.map((row) => (row[column] ?? "").length)));
  return table.map((row) => `${row.map((cell, column) => cell.padEnd(wide[column]!)).join("  ").trimEnd()}\n`).join("");
};
const control = ["ctl-0", "control", "x86-64", "192.0.2.10", "", "", "", "0.1.26", "4"], ingress = ["ingress-0", "ingress", "x86-64", "192.0.2.10", "serving", "", "alive", "0.1.26", "4"];
const worker = (name: string, membership: string): string[] => [name, "worker", "x86-64", "192.0.2.10", membership, "included", "alive", "0.1.26", "4"];
const madeUpKey = "vx_key_made_up";
/** Deploys to a cluster whose vx prints this, and notes the API and the key it was given. */
const deployWith = (prints: string, { status: ends = 0, at = "home/.local/bin" } = {}) => {
  const { above, here, cluster, run } = place(forDeploy), file = cluster(join(here, "cluster")), given = join(above, "given");
  mkdirSync(join(here, "cluster/.virtax-state"));
  writeFileSync(join(here, "cluster/.virtax-state/api-key"), `${madeUpKey}\n`);
  mkdirSync(join(above, at), { recursive: true });
  writeFileSync(join(above, at, "vx"), `#!/bin/bash\necho "$* $VIRTAX_API $VIRTAX_API_KEY" >>"$GIVEN"\ncat <<'T'\n${prints}T\nexit ${ends}\n`);
  chmodSync(join(above, at, "vx"), 0o755);
  const { status, stdout, stderr } = run("deploy", "cluster", { FILE: file, GIVEN: given, VIRTAX_API: "another.example.com", VIRTAX_API_KEY: "another key" });
  assert.match(readFileSync(file, "utf8"), forkex);
  assert.ok(!`${stdout}${stderr}`.includes(madeUpKey), "the key was printed");
  return { status, stderr, given: existsSync(given) ? readFileSync(given, "utf8").trim() : "", above };
};

for (const at of ["home/.local/bin", "bin"]) {
  test(`deploy asks the cluster it deployed to for its workers, with vx in ${at}, and says nothing when all serve (U10)`, () => {
    const { status, stderr, given } = deployWith(listing([control, ingress, worker("worker-0", "serving"), worker("worker-1", "serving")]), { at });
    assert.deepEqual([status, stderr, given], [0, "", `node list 192.0.2.10 ${madeUpKey}`]);
  });
}

for (const membership of ["drained", "draining"]) {
  test(`deploy ends in an error when the only worker is ${membership}, and says how to undo it (U10)`, () => {
    const { status, stderr, given } = deployWith(listing([control, ingress, worker("worker-0", membership)]));
    assert.equal(status, 1, stderr);
    assert.match(stderr, new RegExp(`^worker-0 is ${membership}\\b.*~/\\.local/bin/vx node undrain worker-0$`, "m"));
    assert.equal(given, `node list 192.0.2.10 ${madeUpKey}`, "it did more than ask");
  });
}

test("deploy names the vx that it found when that is not in ~/.local/bin (U10)", () => {
  const { status, stderr, above } = deployWith(listing([control, worker("worker-0", "drained")]), { at: "bin" });
  assert.equal(status, 1, stderr);
  assert.ok(stderr.includes(`${join(above, "bin/vx")} node undrain worker-0`), stderr);
});

test("deploy names only the worker that is drained among several, also beside blank cells (U10)", () => {
  const headings = ["NAME", "KIND", "ARCHITECTURE", "FEATURES", "ADDRESS", "MEMBERSHIP", "PLACEMENT", "HEALTH", "BUILD", "RULES"], with_ = (row: string[], features = ""): string[] => [...row.slice(0, 3), features, ...row.slice(3)];
  const blank = worker("w-3", "serving").with(2, "");
  const { status, stderr } = deployWith(listing([with_(control), with_(worker("drained", "serving"), "gic-v3, gic-v2"), with_(worker("w-2", "drained")), with_(blank)], headings));
  assert.equal(status, 1, stderr);
  assert.deepEqual(stderr.match(/undrain \S+/g), ["undrain w-2"]);
  assert.doesNotMatch(stderr, /^(drained|w-3|ctl-0) is/m);
});

const unreadable: [string, string, number][] = [
  ["nothing", "", 0],
  ["no nodes", "No nodes.\n", 0],
  ["no worker", listing([control, ingress]), 0],
  ["no such column", listing([worker("worker-0", "drained")]).replace("MEMBERSHIP", "STATE     "), 0],
  ["a word that it does not know", listing([control, worker("worker-0", "resting")]), 0],
  ["a worker that says nothing", listing([control, worker("worker-0", "")]), 0],
  ["a failure", "", 1],
  ["a failure after a listing", listing([control, worker("worker-0", "serving")]), 1],
];
for (const [what, prints, ends] of unreadable) {
  test(`deploy says that it can't tell, and ends in an error, when the list of nodes has ${what} (U10)`, () => {
    const { status, stderr } = deployWith(prints, { status: ends });
    assert.equal(status, 1, stderr);
    assert.match(stderr, /can't tell whether .*workers take machines/);
    assert.doesNotMatch(stderr, /undrain|is drained/);
  });
}

test("deploy says that it did not look when there is no vx (U10)", () => {
  const { here, cluster, run } = place(forDeploy), file = cluster(join(here, "cluster")), { status, stderr } = run("deploy", "cluster", { FILE: file });
  assert.equal(status, 0, stderr);
  assert.match(stderr, /can't tell whether .*workers take machines: there is no vx/);
});
