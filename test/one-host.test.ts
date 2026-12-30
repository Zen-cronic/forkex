// What scripts/one-host refuses before it changes anything. It runs whole, with stand-ins for the commands that tell of the
// machine. The download is one too, and it fails, so a machine that is let through gets no further than an empty folder.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scratch = mkdtempSync(join(tmpdir(), "forkallie-one-host-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const bin = join(scratch, "bin"), kvm = join(scratch, "kvm"), GiB = 2 ** 30;
mkdirSync(bin);
writeFileSync(kvm, "");
for (const [name, body] of Object.entries({
  id: "echo root", uname: "echo 7.0.0", sudo: 'shift; exec "$@"', curl: "echo 'the download was reached' >&2; exit 1",
  // As df does it: rounded up to the unit it is asked for.
  df: 'unit=1024; for each; do case $each in -BG) unit=1073741824;; -B1) unit=1;; esac; done; echo Avail; echo $(( (FREE + unit - 1) / unit ))',
})) writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
/** No stand-in can hide a device, so the copy that runs looks for a file instead. */
const script = readFileSync(join(import.meta.dirname, "../scripts/one-host"), "utf8"), copy = join(scratch, "one-host");
let made = 0;
const run = (free: number, device = kvm): { said: string; changed: boolean } => {
  writeFileSync(copy, script.replaceAll("/dev/kvm", device));
  const home = join(scratch, `home-${++made}`);
  mkdirSync(home);
  const { status, stderr } = spawnSync("bash", [copy, join(home, "cluster")], { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, USER: "nobody", FREE: String(free) }, timeout: 30_000 });
  assert.equal(status, 1, stderr);
  return { said: stderr.trim(), changed: existsSync(join(home, "cluster")) };
};

test("one-host goes on with 24 GiB free and a KVM device", () => assert.deepEqual(run(24 * GiB), { said: "the download was reached", changed: true }));
test("one-host refuses a machine with a byte less than 24 GiB free, and does not round it up", () => {
  for (const free of [24 * GiB - 1, 23 * GiB + 1]) assert.deepEqual(run(free), { said: "BLOCKED: 23 GiB free on /, and 24 GiB is the least", changed: false });
});
test("one-host refuses a machine without a KVM device, for root too", () => {
  const { said, changed } = run(24 * GiB, join(scratch, "none"));
  assert.match(said, /^BLOCKED: no /);
  assert.equal(changed, false);
});
