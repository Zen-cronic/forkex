// SW1 and SW2: scripts/deploy with several workers. It asks each worker whether Forkex is up, never from a host that can't reach
// the service, and writes where the collector is into Forkex's block. As in deploy.test.ts, it runs whole, with stand-ins.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scratch = mkdtempSync(join(tmpdir(), "forkex-deploy-workers-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const repo = join(import.meta.dirname, "..");
const noted = 'echo "$(basename "$0") $*" >>"$CALLS"';
const version = String.raw`sed -n 's/^config = .*version = "\([0-9a-f]*\)".*/{"ok":true,"version":"\1"}/p' "$FILE"`;
/** `sleep` does nothing, and `ip` gives this host the address in HERE. */
const standIns: Record<string, string> = {
  timeout: `${noted}; exec /usr/bin/timeout "$@"`, npm: `${noted}; mkdir -p dist; echo "// built" >dist/service.mjs`, crane: noted, sudo: `${noted}; exit 1`, node: `exec '${process.execPath}' "$@"`, sleep: "exit 0",
  ip: 'echo "2: eth0    inet $HERE/24 brd 192.0.2.255 scope global eth0"',
  curl: `${noted}; case "$*" in */v2/) ;; */healthz) ${version} ;; *) exit 1 ;; esac`,
  // What the worker answers, by its address: ANSWERS has "ADDRESS up", "ADDRESS down" or "ADDRESS away".
  ssh: `${noted}; for each; do case $each in *@*) at=\${each#*@} ;; esac; done
case $(sed -n "s/^$at //p" "$ANSWERS") in up) ${version} ;; down) exit 7 ;; *) echo "ssh: connect to host $at port 22: No route to host" >&2; exit 255 ;; esac`,
};
const control = '[cluster]\nname_servers = ["1.1.1.1"]\n\n[[control]]\nname = "ctl-0"\nssh = "ubuntu@192.0.2.10"\nat = "192.0.2.10"\n';
const worker = (n: number): string => `\n[[worker]]\nname = "worker-${n}"\nssh = "ubuntu@192.0.2.${11 + n}"\nat = "192.0.2.${11 + n}"\n`;
const three = control + worker(0) + worker(1) + worker(2);

let made = 0;
function cluster(configuration: string, { here = "192.0.2.10", answers = {}, ...others }: { here?: string; answers?: Record<string, "down" | "away">; curl?: string; ssh?: string; timeout?: string; vx?: string } = {}) {
  const top = join(scratch, `case-${++made}`), [bin, folder, home, root] = ["bin", "cluster", "home", "forkex"].map((name) => join(top, name)) as [string, string, string, string];
  for (const each of [bin, folder, home, root]) mkdirSync(each, { recursive: true });
  const write = (path: string, body: string): void => writeFileSync(path, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  for (const [name, body] of Object.entries({ ...standIns, ...others })) write(join(bin, name), body);
  write(join(folder, "virtax-install"), noted);
  cpSync(join(repo, "scripts"), join(root, "scripts"), { recursive: true });
  for (const name of ["src", "node_modules", "package.json"]) symlinkSync(join(repo, name), join(root, name));
  const file = join(folder, "cluster.toml"), calls = join(top, "calls"), said = join(top, "answers");
  writeFileSync(file, configuration);
  writeFileSync(said, [11, 12, 13].map((n) => `192.0.2.${n} ${answers[`worker-${n - 11}`] ?? "up"}\n`).join(""));
  return {
    now: () => readFileSync(file, "utf8"),
    calls: (program: string) => (existsSync(calls) ? readFileSync(calls, "utf8").split("\n") : []).filter((call) => call.startsWith(`${program} `)),
    deploy: (...options: string[]) => {
      const { status, stdout, stderr } = spawnSync("/bin/bash", [join(root, "scripts/deploy"), folder, ...options], {
        encoding: "utf8", timeout: 60_000, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, TMPDIR: top, USER: "nobody", FILE: file, CALLS: calls, ANSWERS: said, HERE: here },
      });
      return { status, stdout, stderr };
    },
  };
}
const health = (calls: string[]): string[] => calls.filter((call) => call.includes("/healthz"));

test("on a control host that is no worker, deploy asks every worker over ssh, and never the service's address from there (SW1)", () => {
  const { deploy, calls } = cluster(three), { status, stdout, stderr } = deploy();
  assert.equal(status, 0, stderr);
  assert.deepEqual(health(calls("curl")), []);
  const asked = health(calls("ssh")).sort();
  assert.equal(asked.length, 3);
  for (const [n, call] of asked.entries()) {
    assert.match(call, new RegExp(`-o BatchMode=yes .*-o ConnectTimeout=5 .*-- ubuntu@192\\.0\\.2\\.${11 + n} curl .*-m 5 .*http://10\\.64\\.255\\.201:4318/healthz`));
    assert.match(stdout, new RegExp(`^worker-${n}: \\{"ok":true`, "m"));
  }
});

test("deploy says on which worker Forkex did not come up, and what to look at, and ends in an error (SW1)", () => {
  const { deploy, calls } = cluster(three, { answers: { "worker-1": "down" } }), { status, stderr } = deploy();
  assert.equal(status, 1);
  assert.match(stderr, /Forkex did not come up on worker-1\..*\/var\/lib\/virtax\/services\/host\/forkex\/log.*journalctl -u virtax-worker/);
  assert.doesNotMatch(stderr, /worker-[02]/);
  assert.ok(health(calls("ssh")).filter((call) => call.includes("192.0.2.12")).length > 1, "it gave the worker time");
});

test("deploy says of which worker it can't tell, and why, and still asks the others (SW1)", () => {
  const { deploy, calls } = cluster(three, { answers: { "worker-0": "away" } }), { status, stdout, stderr } = deploy();
  assert.equal(status, 1);
  assert.match(stderr, /can't tell whether Forkex is up on worker-0: ssh: connect to host 192\.0\.2\.11 port 22: No route to host\. Look at: ssh ubuntu@192\.0\.2\.11$/m);
  for (const n of [1, 2]) assert.match(stdout, new RegExp(`^worker-${n}: `, "m"));
  assert.deepEqual(health(calls("ssh")).slice(0, 3).map((call) => /@(\S+)/.exec(call)![1]).sort(), ["192.0.2.11", "192.0.2.12", "192.0.2.13"], "one worker took the time of the others");
});

test("a try over ssh ends after 5 s, whatever hangs (SW1)", () => {
  const { deploy, calls } = cluster(three), { status, stderr } = deploy();
  assert.equal(status, 0, stderr);
  assert.deepEqual(calls("timeout").map((call) => call.split(" ").slice(0, 3)), Array(3).fill(["timeout", "5", "ssh"]));
});

test("on a worker, deploy asks the service there, with a limit of 5 s, and the other workers over ssh (SW1)", () => {
  const { deploy, calls } = cluster(three, { here: "192.0.2.12" }), { status, stderr } = deploy();
  assert.equal(status, 0, stderr);
  assert.deepEqual(health(calls("curl")), ["curl -sf -m 5 http://10.64.255.201:4318/healthz"]);
  assert.deepEqual(health(calls("ssh")).map((call) => /@(\S+)/.exec(call)![1]).sort(), ["192.0.2.11", "192.0.2.13"]);
});

test("on one computer, whose worker has no address of its own, nothing goes over ssh (SW1)", () => {
  const { deploy, calls } = cluster('[cluster]\nssh = "nobody@192.0.2.10"\nat = "192.0.2.10"\n\n[[control]]\nname = "ctl-0"\n\n[[worker]]\nname = "worker-0"\n', { here: "198.51.100.7" }), { status, stdout, stderr } = deploy();
  assert.equal(status, 0, stderr);
  assert.match(stdout, /^\{"ok":true/m);
  assert.deepEqual([calls("ssh"), health(calls("curl")).length], [[], 1]);
});

test("however many workers there are, all are asked at once, so that none waits for another's 5 s (Y5)", () => {
  // Each answer comes only when all have been asked, or after 4 s.
  const { deploy, calls } = cluster(control + Array.from({ length: 25 }, (_, n) => worker(n)).join(""), { ssh: `${noted}; for _ in {1..400}; do [ "$(grep -c '^ssh' "$CALLS")" -ge 25 ] && break; /bin/sleep 0.01; done; ${version}` });
  const start = performance.now(), { status, stdout, stderr } = deploy();
  assert.equal(status, 0, stderr);
  assert.ok(performance.now() - start < 8_000);
  assert.equal(health(calls("ssh")).length, 25);
  assert.deepEqual([...stdout.matchAll(/^(worker-\d+): /gm)].map(([, name]) => name), Array.from({ length: 25 }, (_, n) => `worker-${n}`), "in the order of the file");
});

test("the last look at the cluster's workers ends after 5 s too, and says so (Y5)", () => {
  const { deploy, calls } = cluster(three, { vx: "exec /bin/sleep 60", timeout: `${noted}; case "$*" in *"node list") exit 124 ;; esac; exec /usr/bin/timeout "$@"` }), { status, stderr } = deploy();
  assert.equal(status, 1);
  assert.match(stderr, /Forkex is up, but this script can't tell whether the cluster's workers take machines: vx node list gave no answer within 5 s/);
  assert.match(calls("timeout").at(-1)!, /^timeout 5 \S*vx node list$/);
});

const v2 = (then: string): string => `${noted}; case "$*" in */v2/) ${then} ;; */healthz) ${version} ;; *) exit 1 ;; esac`;

test("a registry that takes the connection and never answers ends the script, before anything is built", { timeout: 90_000 }, async () => {
  // Nothing here reads what is sent. The system takes the connections, also while this process waits for the script.
  const silent = createServer(() => {});
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  try {
    const { deploy, calls } = cluster(three, { curl: v2(`exec /usr/bin/curl "\${@/192.0.2.10:5000/127.0.0.1:${(silent.address() as AddressInfo).port}}"`) }), { status, stderr } = deploy();
    // Without a limit, it is ended from here after 60 s, and has no status.
    assert.equal(status, 1, stderr);
    assert.match(stderr, /^The registry at http:\/\/192\.0\.2\.10:5000 did not answer within 30 s\. Look at \S+\/forkex-registry\.log, and at what else uses that port\.$/m);
    assert.ok(calls("curl").length > 2, "it was asked again");
    for (const program of ["npm", "virtax-install"]) assert.deepEqual(calls(program), []);
  } finally { silent.close(); }
});

test("deploy starts a registry when there is none, waits for it, and goes on", () => {
  const { deploy, calls } = cluster(three, { curl: v2(`[ "$(grep -c /v2/ "$CALLS")" -gt 4 ] || exit 7`) }), { status, stderr } = deploy();
  assert.equal(status, 0, stderr);
  assert.equal(calls("curl").filter((call) => call.endsWith("/v2/")).length, 5);
  assert.equal(calls("virtax-install").length, 1);
});

const url = "http://192.0.2.10:7411", secret = "sto_912cdef976507f66bcec/FORKEX_COLLECT_TOKEN";
const settings = /collect = \{ "url" = "http:\/\/192\.0\.2\.10:7411", "token" = "FORKEX_COLLECT_TOKEN" \}/, variables = /^variables = \{ .*"FORKEX_COLLECT_TOKEN" = \{ "store" = "sto_912cdef976507f66bcec", "name" = "FORKEX_COLLECT_TOKEN" \} \}$/m;

test("one deployment writes where the collector is and which secret has its token, and the next one keeps both (SW2)", () => {
  const { deploy, now, calls } = cluster(three);
  for (const options of [["--collect", url, "--secret", secret], []]) {
    const { status, stderr } = deploy(...options);
    assert.equal(status, 0, stderr);
    assert.match(now(), settings);
    assert.match(now(), variables);
  }
  assert.equal(calls("virtax-install").length, 2);
});

test("a new address replaces the one there, and the block's other variables and the worker's name stay (SW2)", () => {
  const block = `# forkex begin\n[[cluster.host_services]]\nname = "forkex"\nat = "10.64.255.201"\nimage = "old"\nconfig = { port = 4318, version = "0123456789ab", worker = "w", collect = { url = "http://192.0.2.99:1", token = "OLD" } }\nvariables = { MORE = { store = "sto_1", name = "more" }, FORKEX_COLLECT_TOKEN = { store = "sto_2", name = "old" } }\n# forkex end\n`;
  const { deploy, now } = cluster(three + block), { status, stderr } = deploy("--secret", secret, "--collect", url);
  assert.equal(status, 0, stderr);
  assert.match(now(), settings);
  assert.match(now(), variables);
  assert.match(now(), /worker = "w"/);
  assert.match(now(), /"MORE" = \{ "store" = "sto_1", "name" = "more" \}/);
  assert.doesNotMatch(now(), /192\.0\.2\.99|sto_2/);
});

const aToken = "0f".repeat(32);
for (const [what, options, says] of [
  ["only the address", ["--collect", url], /--collect and --secret go together/],
  ["only the secret", ["--secret", secret], /--collect and --secret go together/],
  ["the token itself for the secret", ["--collect", url, "--secret", aToken], /--secret takes STORE\/NAME, such as sto_…\/FORKEX_COLLECT_TOKEN, and never the token itself/],
  ["the token itself for the name in the store", ["--collect", url, "--secret", `${aToken}/FORKEX_COLLECT_TOKEN`], /--secret takes STORE\/NAME/],
  ["an address without http", ["--collect", "192.0.2.10:7411", "--secret", secret], /--collect takes the collector's address, such as http:\/\/10\.0\.0\.10:7411/],
  ["an address with a password", ["--collect", `http://a:${aToken}@192.0.2.10:7411`, "--secret", secret], /--collect takes the collector's address/],
  ["an option it does not know", ["--colect", url], /usage: scripts\/deploy/],
  ["an option without its value", ["--collect"], /usage: scripts\/deploy/],
] as const) {
  test(`deploy refuses ${what}, and changes, builds and installs nothing (SW2)`, () => {
    const { deploy, now, calls } = cluster(three), { status, stderr } = deploy(...options);
    assert.notEqual(status, 0);
    assert.match(stderr, says);
    assert.ok(!stderr.includes(aToken), "it repeated the token");
    assert.ok(now() === three, "the configuration was changed");
    for (const program of ["npm", "crane", "virtax-install"]) assert.deepEqual(calls(program), []);
  });
}
