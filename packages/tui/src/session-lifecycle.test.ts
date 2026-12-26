import { test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Keep the offline adapters out of other suites and make restart cross a process boundary.
function run(...steps: string[]) {
  const directory = mkdtempSync(join(process.env.NEXNET_TEST_WORK_DIR ?? tmpdir(), "offline-session-"));
  try {
    for (const step of steps) {
      const child = Bun.spawnSync(
        [
          process.execPath,
          "--no-install",
          "--no-env-file",
          join(import.meta.dir, "fixtures/offline-session.ts"),
          step,
          directory,
        ],
        {
          env: { PATH: process.env.PATH, HOME: directory, TMPDIR: directory },
          timeout: 5000,
        },
      );
      if (child.exitCode !== 0 || child.stdout.toString().trim() !== `completed ${step}`)
        throw new Error(`${step} did not finish (exit ${child.exitCode}): ${child.stderr.toString()}`);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("same-store restart recovers only that identity's DMs and queue, not replacement-device history", () => {
  run("seed", "restart");
});

test("signing out while the device is reopening releases the store before authorization returns", () =>
  run("cancel-device"));
test("signing out during room setup releases the pending store and ignores a late response", () => run("cancel-room"));
test("a device revoked during room setup cannot open its inbox or retry its outbox", () => run("revoked-opening"));
test("logout releases the store before pending work returns and isolates the next identity", () => run("logout"));
test("relay interruption permits reconnect, but rejected authentication ends access", () => run("rejected"));
test("only a verified loss of device authority ends the session during room refresh", () => run("revoked"));
test("revocation observed by a DM lookup ends access before the next poll", () => run("dm"));
test("revocation observed while posting ends private access without waiting for the next poll", () => run("post"));
test("an incomplete outbox fails closed and releases the device directory", () => run("incomplete"));
