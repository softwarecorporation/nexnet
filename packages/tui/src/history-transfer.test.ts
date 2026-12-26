import { test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "@nexnet/crypto";

// Keep the relay and public certificate directory synthetic. Never persist an unlock key in the fixture.
function run(...steps: string[]) {
  const directory = mkdtempSync(join(process.env.NEXNET_TEST_WORK_DIR ?? tmpdir(), "history-"));
  const unlock = randomBytes(32);
  try {
    for (const step of steps) {
      const child = Bun.spawnSync(
        [
          process.execPath,
          "--no-install",
          "--no-env-file",
          "--preload",
          Bun.resolveSync("@opentui/solid/preload", import.meta.dir),
          join(import.meta.dir, "fixtures/offline-history.ts"),
          step,
          directory,
        ],
        { stdin: unlock, env: { PATH: process.env.PATH, HOME: directory, TMPDIR: directory }, timeout: 15_000 },
      );
      if (child.exitCode !== 0 || child.stdout.toString().trim() !== `completed ${step}`)
        throw new Error(`${step} did not finish (exit ${child.exitCode}): ${child.stderr.toString()}`);
    }
  } finally {
    unlock.fill(0);
    rmSync(directory, { recursive: true, force: true });
  }
}

test("history transfer: one approved DM across processes, no transport state, restart and retention", () => {
  run("transfer", "restart");
}, 30_000);

test(
  "history transfer: cancelling exports nothing, changed conversations need consent again, one-use restore",
  () => run("export"),
  15_000,
);

test(
  "history transfer: rejects another account, same device, altered files and substituted requests without writes",
  () => run("reject"),
  15_000,
);

test(
  "history transfer: rechecks both approvals, freshness and session lifetime at confirmation",
  () => run("authority"),
  15_000,
);

test(
  "history transfer: interrupted import preserves current DMs, explicit retry and replay add each text once",
  () => run("retry", "merged"),
  30_000,
);

test(
  "history transfer: tied timestamps keep their order on restart and conflicting copies cannot overwrite history",
  () => run("ties", "reopened-ties"),
  30_000,
);
