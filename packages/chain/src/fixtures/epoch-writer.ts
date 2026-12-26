import { writeSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { committeeGenesisSchema, finalitySchema } from "../consensus.js";
import {
  SyntheticEpochStore,
  syntheticApplicationArchiveSchema,
  syntheticApplicationConversionSchema,
  syntheticApplicationUpdateSchema,
  transitionSchema,
} from "./epoch-store.js";
import { SyntheticStateRuntime } from "./inauguration-state.js";

const common = z.object({ path: z.string().min(1), genesis: committeeGenesisSchema, pauseBeforeCommit: z.boolean() });
const input = z
  .union([
    common
      .extend({
        operation: z.enum(["handoff", "application"]).default("handoff"),
        transition: transitionSchema,
        proof: finalitySchema,
      })
      .strict(),
    common.extend({ operation: z.literal("update"), update: syntheticApplicationUpdateSchema }).strict(),
    common.extend({ operation: z.literal("convert"), conversion: syntheticApplicationConversionSchema }).strict(),
    common.extend({ operation: z.literal("import"), archive: syntheticApplicationArchiveSchema }).strict(),
  ])
  .parse(JSON.parse(await Bun.stdin.text()));
const store = new SyntheticEpochStore(input.path, input.genesis);
try {
  const beforeCommit = () => {
    if (input.pauseBeforeCommit) {
      writeSync(1, "uncommitted\n");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
  };
  if (input.operation === "update") store.updateApplication(input.update, beforeCommit);
  else if (input.operation === "convert") store.convertApplication(input.conversion, beforeCommit);
  else if (input.operation === "import")
    await store.importApplication(
      input.archive,
      new SyntheticStateRuntime(
        process.env.NEXNET_IN_BINARY ?? "in",
        process.env.NEXNET_TEST_WORK_DIR ?? resolve(import.meta.dir, "../../../../../chain-tests"),
      ),
      beforeCommit,
    );
  else if (input.operation === "application") store.commitApplication(input.transition, input.proof, beforeCommit);
  else store.commit(input.transition, input.proof, beforeCommit);
  writeSync(1, "committed\n");
} finally {
  store.close();
}
