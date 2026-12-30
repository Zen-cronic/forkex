// U10, settled items 3 and 4: what scripts/deploy does beside a service whose port it can't find, and beside a forkex block that
// it did not write. U14: what it does when the lines around its own block are not one pair. At the end, decided after review: how it
// reads the configuration, and what it leaves for the next deployment. As in deploy.test.ts, it runs whole, on a cluster that is only a folder, with stand-ins for all it calls.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scratch = mkdtempSync(join(tmpdir(), "forkex-beside-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const repo = join(import.meta.dirname, ".."), bin = join(scratch, "bin"), temporary = join(scratch, "tmp");
for (const folder of [bin, temporary]) mkdirSync(folder);
const standIn = (path: string, body: string): void => writeFileSync(path, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
const noted = 'echo "$(basename "$0") $*" >>"$CALLS"';
standIn(join(bin, "npm"), `${noted}; mkdir -p dist; echo "// built" >dist/service.mjs`);
standIn(join(bin, "crane"), noted);
standIn(join(bin, "sudo"), `${noted}; exit 1`);
standIn(join(bin, "curl"), `${noted}; ` + String.raw`case "$*" in */v2/) ;; */healthz) sed -n 's/^config = .*version = "\([0-9a-f]*\)".*/\1/p' "$CLUSTER/cluster.toml" ;; *) exit 1 ;; esac`);
standIn(join(bin, "node"), `exec '${process.execPath}' "$@"`);

const address = "10.64.255.201", base = '[cluster]\nat = "192.0.2.10"\n';
const block = (name: string, at: string, rest = ""): string => `
[[cluster.host_services]]
name = "${name}"
at = "${at}"
image = "192.0.2.10:5000/${name}:1f2e3d4c5b6a"
${rest}`;

let made = 0;
const deployBeside = (configuration: string, path = `${bin}:/usr/bin:/bin`, times = 1) => {
  const own = join(scratch, `case-${++made}`), folder = join(own, "cluster"), root = join(own, "forkex"), home = join(own, "home"), calls = join(own, "calls");
  for (const each of [folder, root, home]) mkdirSync(each, { recursive: true });
  cpSync(join(repo, "scripts"), join(root, "scripts"), { recursive: true });
  for (const name of ["src", "node_modules", "package.json"]) symlinkSync(join(repo, name), join(root, name));
  const file = join(folder, "cluster.toml");
  writeFileSync(file, configuration);
  standIn(join(folder, "virtax-install"), noted);
  const deploy = () => spawnSync("/bin/bash", [join(root, "scripts/deploy"), folder], {
    encoding: "utf8", timeout: 30_000,
    env: { PATH: path, HOME: home, TMPDIR: temporary, USER: "nobody", CLUSTER: folder, CALLS: calls },
  });
  let { status, stderr } = deploy();
  for (let nth = 1; nth < times && status === 0; nth++) ({ status, stderr } = deploy());
  return { status, stderr, file, now: readFileSync(file, "utf8"), called: existsSync(calls) };
};

const portless: [string, string][] = [
  ["no config", ""],
  ["a config without a port", 'config = { database = "/var/lib/calls.sqlite" }\n'],
  ["a port under a longer name only", "config = { metrics_port = 4318 }\n"],
  ["a port inside a text only", 'config = { upstream = "db?port=4318" }\n'],
  ["a port in its arguments only", 'args = ["--port", "4318"]\n'],
];
for (const [what, rest] of portless) {
  test(`deploy goes on beside a service at Forkex's address with ${what}, and warns once (U10, settled 3)`, () => {
    const { status, stderr, now } = deployBeside(base + block("call-ledger", address, rest));
    assert.equal(status, 0, stderr);
    const warnings = stderr.split("\n").filter((line) => /warning/i.test(line));
    assert.equal(warnings.length, 1, stderr);
    assert.ok(warnings[0]?.includes("call-ledger"), "it did not name the service");
    assert.ok(now.startsWith(base + block("call-ledger", address, rest)), "what was there has changed");
    assert.match(now, /^name = "forkex"$/m);
  });
}

test("deploy gives no warning when the port is known, or the address is another (U10, settled 3)", () => {
  for (const other of [block("call-ledger", address, "config = { port = 8080 }\n"), block("call-ledger", "10.64.255.202")]) {
    const { status, stderr } = deployBeside(base + other);
    assert.equal(status, 0, stderr);
    assert.doesNotMatch(stderr, /warning/i);
  }
});

const ownName: [string, string][] = [
  ["at Forkex's address and port", block("forkex", address, "config = { port = 4318 }\n")],
  ["at Forkex's address, with no port", block("forkex", address)],
  // Virtax takes no two host services of one name, whatever their addresses.
  ["at another address", block("forkex", "10.64.255.202", "config = { port = 4318 }\n")],
];
for (const [where, other] of ownName) {
  test(`deploy refuses beside a forkex block that it did not write, ${where} (U10, settled 4)`, () => {
    const { status, stderr, file, now, called } = deployBeside(base + other);
    assert.notEqual(status, 0, "it went on, and ended with 0");
    for (const part of ["forkex", file, /at = "(.*)"/.exec(other)![1]!]) assert.ok(stderr.includes(part), `it did not name ${part}`);
    assert.match(stderr, /\bremove\b/i);
    assert.equal(now, base + other);
    assert.equal(called, false, "something was built, uploaded or installed");
  });
}

const begin = "# forkex begin\n", end = "# forkex end\n";
const own = block("forkex", address, 'config = { port = 4318, version = "0123456789ab" }\n').trimStart();
const before = block("metadata", "10.64.255.200"), later = block("call-ledger", "10.64.255.202", "config = { port = 8080 }\n");
const unpaired: [string, string, RegExp][] = [
  ["a begin without an end", base + before + begin + own + later, /"# forkex end" is missing/],
  ["a begin alone, after everything else", base + before + later + begin, /"# forkex end" is missing/],
  ["an end without a begin", base + before + own + end + later, /"# forkex begin" is missing/],
  ["the end before the begin", base + before + end + own + begin + later, /"# forkex begin" is missing[^]*"# forkex end" is missing/],
  ["a second begin before the end", base + begin + own + later + begin + own + end, /"# forkex end" is missing/],
  ["a second end after the pair", base + begin + own + end + later + end, /"# forkex begin" is missing/],
  ["two pairs", base + begin + own + end + later + begin + own + end, /more than one/],
];
for (const [what, configuration, says] of unpaired) {
  test(`deploy refuses, and changes and fetches nothing, when the configuration has ${what} (U14)`, () => {
    const { status, stderr, file, now, called } = deployBeside(configuration);
    assert.ok(now === configuration, "the configuration was changed");
    assert.equal(status, 1, stderr);
    assert.match(stderr, says);
    assert.ok(stderr.includes(file), "it did not name the file");
    assert.equal(called, false, "something was fetched, built, uploaded or installed");
  });
}

test("deploy replaces the one pair, and leaves the services before and after it as they were (U14)", () => {
  const { status, stderr, now } = deployBeside(base + before + begin + own + end + later);
  assert.equal(status, 0, stderr);
  assert.ok(now.startsWith(base + before + later + begin), "what was there has changed");
  assert.ok(now.endsWith(end) && !now.includes("0123456789ab"), "the old block is still there");
  assert.equal(now.match(/^name = "forkex"$/gm)?.length, 1);
});

const theirs = (lines: string): string => `\n${lines}\n`;
const assertRefused = ({ status, stderr, file, now, called }: ReturnType<typeof deployBeside>, configuration: string, ...says: string[]): void => {
  assert.equal(status, 1, stderr);
  assert.doesNotMatch(stderr, /Traceback/);
  for (const part of [file, ...says]) assert.ok(stderr.includes(part), `stderr did not name ${part}: ${stderr}`);
  assert.ok(now === configuration, "the configuration was changed");
  assert.equal(called, false, "something was fetched, built, uploaded or installed");
};

const inTheWay: [string, string][] = [
  ["as Forkex writes its own", base + block("call-ledger", address, "config = { port = 4318 }\n")],
  ["with an apostrophe in a comment", base + block("call-ledger", address, "config = { port = 4318 }\n").replace("services]]", "services]] # owner's service")],
  ["with quoted keys", base + theirs(`[["cluster"."host_services"]]\n"name" = "call-ledger"\n'at' = "${address}"\nconfig = { "port" = 4318 }`)],
  ["with an underscore in the port", base + block("call-ledger", address, "config = { port = 4_318 }\n")],
  ["with the port in base 16", base + block("call-ledger", address, "config = { port = 0x10DE }\n")],
  ["with another port nested in its config", base + block("call-ledger", address, "config = { upstream = { port = 8080 }, port = 4318 }\n")],
  ["with a dotted key", base + block("call-ledger", address, "config.port = 4318\n")],
  ["in an inline array", `${base}host_services = [\n  { name = "call-ledger", at = "${address}", config = { port = 4318 } },\n]\n`],
];
for (const [how, configuration] of inTheWay) {
  test(`deploy refuses, on stderr, a service with Forkex's address and port that is written ${how} (U10)`, () => {
    assertRefused(deployBeside(configuration), configuration, "call-ledger", `${address}:4318`, "another address");
  });
}

test("deploy refuses a forkex block that it did not write when its name is a quoted key (U10, settled 4)", () => {
  const configuration = base + block("forkex", "10.64.255.202").replace("name =", '"name" =');
  assertRefused(deployBeside(configuration), configuration, "forkex", "10.64.255.202");
});

const elsewhere: [string, string][] = [
  ["43180, written 4318_0", "config = { port = 4318_0 }\n"],
  ["8080, with 4318 as that of its upstream", "config = { port = 8080, upstream = { port = 4318 } }\n"],
];
for (const [port, rest] of elsewhere) {
  test(`deploy goes on without a warning beside a service at Forkex's address whose port is ${port} (U10)`, () => {
    const { status, stderr, now } = deployBeside(base + block("call-ledger", address, rest));
    assert.equal(status, 0, stderr);
    assert.doesNotMatch(stderr, /warning/i);
    assert.ok(now.startsWith(base + block("call-ledger", address, rest)), "what was there has changed");
  });
}

for (const port of ['"4318"', "4318.0", "true"]) {
  test(`deploy warns on stderr when the other service's port is not a whole number: ${port} (U10, settled 3)`, () => {
    const { status, stderr } = deployBeside(base + block("call-ledger", address, `config = { port = ${port} }\n`));
    assert.equal(status, 0, stderr);
    assert.match(stderr, /^Warning: .*call-ledger/m);
  });
}

test("deploy refuses a configuration that is not valid TOML, with the line of the fault (U10)", () => {
  const configuration = `${base}name = \n`;
  assertRefused(deployBeside(configuration), configuration, "line 3");
});

const closed: [string, string][] = [
  ["its host services in an inline array", `${base}host_services = [{ name = "call-ledger", at = "10.64.255.202" }]\n`],
  ["an empty array of host services", `${base}host_services = []\n`],
  ["one host service as a plain table", `${base}\n[cluster.host_services]\nname = "call-ledger"\nat = "10.64.255.202"\n`],
  ["the cluster as an inline table", 'cluster = { at = "192.0.2.10" }\n'],
];
for (const [what, configuration] of closed) {
  test(`deploy refuses a valid configuration that its block would make invalid: ${what} (U10)`, () => {
    assertRefused(deployBeside(configuration), configuration, "[[cluster.host_services]]");
  });
}

test("deploy refuses when another service stands between the lines around Forkex's block (U10)", () => {
  for (const between of [own + block("call-ledger", "10.64.255.202"), block("call-ledger", "10.64.255.202") + own]) {
    const configuration = base + begin + between + end;
    assertRefused(deployBeside(configuration), configuration, "call-ledger", "# forkex begin");
  }
});

test("deploy refuses when another table stands between the lines around Forkex's block (U10)", () => {
  const configuration = `${base}${begin}${own}[[worker]]\nname = "worker-0"\n${end}`;
  assertRefused(deployBeside(configuration), configuration, "worker", "# forkex begin");
});

const tools = join(scratch, "tools"), old = join(scratch, "old");
for (const folder of [tools, old]) mkdirSync(folder);
for (const tool of ["dirname", "sed", "awk"]) symlinkSync(join("/usr/bin", tool), join(tools, tool));
standIn(join(old, "python3"), `echo "ModuleNotFoundError: No module named 'tomllib'" >&2; exit 1`);
for (const [what, path] of [["there is no python3", `${bin}:${tools}`], ["python3 is older than 3.11", `${old}:${bin}:/usr/bin:/bin`]] as const) {
  test(`deploy refuses, and says what it needs, when ${what} (U10)`, () => {
    const { status, stderr, now, called } = deployBeside(base, path);
    assert.equal(status, 1, stderr);
    assert.match(stderr, /python3.*3\.11/i);
    assert.ok(now === base, "the configuration was changed");
    assert.equal(called, false, "something was fetched, built, uploaded or installed");
  });
}

test("deploy gives its block lines of its own when the configuration has no newline at its end, and replaces it the next time (U10)", () => {
  const configuration = `${base}[[worker]]\nname = "worker-0"`;
  for (const times of [1, 2]) {
    const { status, stderr, now } = deployBeside(configuration, undefined, times);
    assert.equal(status, 0, stderr);
    assert.ok(now.startsWith(`${configuration}\n${begin}[[cluster.host_services]]\n`) && now.endsWith(end), now);
    assert.equal(now.match(/^name = "forkex"$/gm)?.length, 1);
  }
});
