// U10 and U14, decided after the second review: scripts/deploy changes the text of cluster.toml that it checked, and no other, and
// only where Forkex's own block is. As in deploy.test.ts, it runs whole, on a cluster that is only a folder, with stand-ins.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scratch = mkdtempSync(join(tmpdir(), "forkex-file-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const repo = join(import.meta.dirname, ".."), bin = join(scratch, "bin"), temporary = join(scratch, "tmp");
for (const folder of [bin, temporary]) mkdirSync(folder);
const standIn = (path: string, body: string): void => writeFileSync(path, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
const noted = 'echo "$(basename "$0") $*" >>"$CALLS"';
// What a test does to the configuration while the script is at work, it does during the build.
standIn(join(bin, "npm"), `${noted}; mkdir -p dist; echo "// built" >dist/service.mjs; bash -c "$DURING"`);
standIn(join(bin, "crane"), noted);
standIn(join(bin, "sudo"), `${noted}; exit 1`);
standIn(join(bin, "curl"), `${noted}; ` + String.raw`case "$*" in */v2/) ;; */healthz) sed -n 's/^config = .*version = "\([0-9a-f]*\)".*/\1/p' "$FILE" ;; *) exit 1 ;; esac`);
standIn(join(bin, "node"), `exec '${process.execPath}' "$@"`);

const address = "10.64.255.201", base = '[cluster]\nat = "192.0.2.10"\n', begin = "# forkex begin\n", end = "# forkex end\n";
const block = (name: string, at: string, rest = ""): string => `
[[cluster.host_services]]
name = "${name}"
at = "${at}"
image = "192.0.2.10:5000/${name}:1f2e3d4c5b6a"
${rest}`;
const own = block("forkex", address, 'config = { port = 4318, version = "0123456789ab" }\n').trimStart();
const before = block("metadata", "10.64.255.200"), later = block("call-ledger", "10.64.255.202", "config = { port = 8080 }\n");
const crlf = (text: string): string => text.replaceAll("\n", "\r\n");

let made = 0;
/** A folder with the cluster in "cluster", beside the copy of the repository in "forkex". */
const clusterWith = (configuration: string) => {
  const above = join(scratch, `case-${++made}`), folder = join(above, "cluster"), root = join(above, "forkex"), home = join(above, "home"), calls = join(above, "calls");
  for (const each of [folder, root, home]) mkdirSync(each, { recursive: true });
  cpSync(join(repo, "scripts"), join(root, "scripts"), { recursive: true });
  for (const name of ["src", "node_modules", "package.json"]) symlinkSync(join(repo, name), join(root, name));
  const file = join(folder, "cluster.toml");
  writeFileSync(file, configuration);
  standIn(join(folder, "virtax-install"), noted);
  return {
    folder, root, file,
    now: () => readFileSync(file, "utf8"),
    calls: () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []),
    deploy: ({ during = "", directory = folder } = {}) => {
      const { status, stderr } = spawnSync("/bin/bash", [join(root, "scripts/deploy"), directory], {
        cwd: above, encoding: "utf8", timeout: 30_000,
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, TMPDIR: temporary, USER: "nobody", FILE: file, CALLS: calls, DURING: during },
      });
      return { status, stderr };
    },
  };
};
const installs = (calls: string[]): number => calls.filter((call) => call === "virtax-install up cluster.toml").length;
const assertRefused = (configuration: string, ...says: string[]): void => {
  const cluster = clusterWith(configuration), { status, stderr } = cluster.deploy();
  assert.equal(status, 1, stderr);
  assert.doesNotMatch(stderr, /Traceback/);
  for (const part of [cluster.file, ...says]) assert.ok(stderr.includes(part), `stderr did not name ${part}: ${stderr}`);
  assert.ok(cluster.now() === configuration, "the configuration was changed");
  assert.deepEqual(cluster.calls(), []);
};

const changes: [string, string, string][] = [
  ["the end marker is removed", `sed -i '/^# forkex end$/d' "$FILE"`, base + begin + own + later],
  ["a service is added", `echo '# more' >>"$FILE"`, `${base}${begin}${own}${end}${later}# more\n`],
];
for (const [what, during, changed] of changes) {
  test(`deploy leaves the configuration as it finds it when ${what} during the build (U14)`, () => {
    const cluster = clusterWith(base + begin + own + end + later), { status, stderr } = cluster.deploy({ during });
    assert.ok(cluster.now() === changed, "the configuration was changed");
    assert.equal(status, 1, stderr);
    assert.match(stderr, /changed during .*again/s);
    assert.ok(stderr.includes(cluster.file), "it did not name the file");
    assert.equal(installs(cluster.calls()), 0);
    assert.deepEqual(readdirSync(cluster.folder).sort(), ["cluster.toml", "virtax-install"]);
  });
}

test("deploy refuses marker lines inside another service's text (U14)", () => {
  const text = `"""\n${begin}# important\n${end}"""`;
  assertRefused(base + block("call-ledger", "10.64.255.202", `config = { notes = ${text} }\n`), "call-ledger", "# forkex begin");
});

test("deploy refuses marker lines with no service between them (U14)", () => {
  assertRefused(`${base}${begin}# nothing here\n${end}${later}`, "# forkex begin");
});

test("deploy refuses when a table of Forkex's block stands after the end marker (U14)", () => {
  assertRefused(`${base}${before}${begin}${own}${end}[cluster.host_services.variables]\nLEVEL = "low"\n`, "# forkex end");
});

for (const second of [true, false]) {
  test(`deploy uses the folder that a relative name means where it is called, ${second ? "also with" : "without"} one of that name in the repository (U10)`, () => {
    const cluster = clusterWith(base), other = join(cluster.root, "cluster"), unchecked = base + begin + own + later;
    if (second) {
      mkdirSync(other);
      writeFileSync(join(other, "cluster.toml"), unchecked);
      standIn(join(other, "virtax-install"), 'echo "the other installer" >>"$CALLS"');
    }
    const { status, stderr } = cluster.deploy({ directory: "cluster" });
    if (second) assert.ok(readFileSync(join(other, "cluster.toml"), "utf8") === unchecked, "the other configuration was changed");
    assert.equal(status, 0, stderr);
    assert.match(cluster.now(), /^name = "forkex"$/m);
    assert.equal(installs(cluster.calls()), 1);
    assert.ok(!cluster.calls().includes("the other installer"));
  });
}

test("deploy refuses a begin marker without an end in a file with CRLF line ends (U14)", () => {
  assertRefused(crlf(base + later + begin), '"# forkex end" is missing');
});

test("deploy replaces its block in a file with CRLF line ends, and keeps to them (U14)", () => {
  const cluster = clusterWith(crlf(base + before + begin + own + end + later));
  for (let nth = 0; nth < 2; nth++) {
    const { status, stderr } = cluster.deploy();
    assert.equal(status, 0, stderr);
  }
  const now = cluster.now();
  assert.ok(now.startsWith(crlf(base + before + later + begin)) && now.endsWith(crlf(end)), now);
  assert.doesNotMatch(now, /[^\r]\n|\r[^\n]|0123456789ab/);
  assert.equal(now.match(/^name = "forkex"\r$/gm)?.length, 1);
});

test("deploy gives the number of the last line when the fault is at the end of the configuration (U10)", () => {
  assertRefused(`${base}name =`, "line 3");
  assertRefused(`${base}name = """\ntext\n`, "line 4");
});

test("deploy keeps the file's permissions, and a link to it (U10)", () => {
  const cluster = clusterWith(base), real = join(cluster.root, "real.toml");
  writeFileSync(real, base);
  chmodSync(real, 0o640);
  rmSync(cluster.file);
  symlinkSync(real, cluster.file);
  const { status, stderr } = cluster.deploy();
  assert.equal(status, 0, stderr);
  assert.ok(lstatSync(cluster.file).isSymbolicLink(), "the link was replaced");
  assert.match(readFileSync(real, "utf8"), /^name = "forkex"$/m);
  assert.equal(statSync(real).mode & 0o777, 0o640);
  assert.deepEqual(readdirSync(cluster.root).filter((name) => name.includes("toml")), ["real.toml"]);
});

test("deploy goes on beside a setting that is not equal to itself, or a date (U14)", () => {
  const theirs = block("call-ledger", "10.64.255.202", "config = { ratio = nan, since = 2026-12-30 }\n"), cluster = clusterWith(base + begin + own + end + theirs);
  const { status, stderr } = cluster.deploy();
  assert.equal(status, 0, stderr);
  assert.ok(cluster.now().startsWith(base + theirs + begin));
});

test("deploy takes the address from the first control node when the cluster names none, and refuses when neither does (U10)", () => {
  const cluster = clusterWith('[cluster]\n\n[[control]]\nname = "ctl-0"\nat = "192.0.2.10"\n'), { status, stderr } = cluster.deploy();
  assert.equal(status, 0, stderr);
  assert.match(cluster.now(), /^image = "192\.0\.2\.10:5000\/forkex:[0-9a-f]{12}"$/m);
  assertRefused('[cluster]\ndead_after = 30\n', "address");
});

const node = '[[control]]\nname = "ctl-0"\nat = "192.0.2.10"\n';
for (const [what, configuration] of [["no cluster table", node], ["an empty cluster table", `[cluster]\n\n${node}`]] as const) {
  test(`deploy adds its block to a configuration with ${what}, and replaces it the next time (U10)`, () => {
    const cluster = clusterWith(configuration);
    for (let nth = 0; nth < 2; nth++) {
      const { status, stderr } = cluster.deploy();
      assert.equal(status, 0, stderr);
      assert.ok(cluster.now().startsWith(configuration + begin) && cluster.now().endsWith(end), cluster.now());
      assert.equal(cluster.now().match(/^name = "forkex"$/gm)?.length, 1);
    }
  });
}

test("deploy still refuses when more than its block is between the lines and there is no cluster table (U14)", () => {
  assertRefused(`${node}${begin}${own}[[worker]]\nname = "worker-0"\n${end}`, "worker", "# forkex begin");
  assertRefused(`${node}${begin}${own}[cluster.api]\nhost = "api.example.com"\n${end}`, "api", "# forkex begin");
});
