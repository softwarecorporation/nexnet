import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { digest, hex32 } from "../protocol.js";
import { applicationSnapshotSchema } from "./epoch-store.js";

const valuesSchema = z
  .array(
    z
      .number()
      .int()
      .min(0)
      .max(Number.MAX_SAFE_INTEGER - 1),
  )
  .max(65_536);
const identitySchema = z.array(z.number().int().min(0).max(255)).length(96);

/** Disposable synthetic state only. No production executor or validator imports this runtime. */
export class SyntheticStateRuntime {
  private readonly source = readFileSync(new URL("./application-state.in", import.meta.url), "utf8");
  readonly applicationHash = digest("nexnet synthetic inauguration state v1", this.source);

  constructor(
    private readonly binary: string,
    private readonly workDir: string,
  ) {
    if (!Bun.which(binary)) throw new Error("Synthetic state import requires the inauguration compiler");
    mkdirSync(workDir, { recursive: true });
  }

  async execute(input: unknown, identity: unknown): Promise<number[]> {
    const values = valuesSchema.parse(input);
    const expected = identitySchema.parse(identity);
    const dir = mkdtempSync(join(this.workDir, "synthetic-import-"));
    const entry = join(dir, "state.in");
    writeFileSync(
      entry,
      `${this.source}\nfn main() -> Int { return import_export([${values.join(",")}], [${expected.join(",")}]); }\n`,
    );
    try {
      const child = Bun.spawn([this.binary, "execute", "--verbose", entry], {
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(15_000),
      });
      const [status, output, errors] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      const codes = [...`${output}\n${errors}`.matchAll(/Execution completed with result: Int\((\d+)\)/g)];
      if (codes.length !== 1)
        throw new Error(`Synthetic inauguration execution failed (${status}): ${errors.slice(0, 400)}`);
      if (codes[0]?.[1] !== "0" || status !== 0)
        throw new Error(`Synthetic inauguration import rejected (rule ${codes[0]?.[1]}, status ${status})`);
      const frames = [...output.matchAll(/NEXNET-SYNTHETIC-STATE-BEGIN\n([\d\n]+)NEXNET-SYNTHETIC-STATE-END\n/g)];
      if (frames.length !== 1 || !frames[0]?.[1]) throw new Error("Missing compiled synthetic state export");
      const exported = valuesSchema.parse(frames[0][1].trimEnd().split("\n").map(Number));
      if (JSON.stringify(exported) !== JSON.stringify(values))
        throw new Error("Compiled synthetic state round-trip changed data");
      return exported;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async roundTrip(input: unknown, source: string): Promise<z.infer<typeof applicationSnapshotSchema>> {
    const snapshot = applicationSnapshotSchema.parse(input);
    const identity = [source, this.applicationHash, snapshot.committeeId].flatMap((id) => [
      ...Buffer.from(hex32.parse(id), "hex"),
    ]);
    const values = [1, snapshot.revision, ...identity, snapshot.state.records.length];
    const field = (text: string) => {
      const bytes = Buffer.from(text, "utf8");
      values.push(bytes.length, ...bytes);
    };
    for (const record of snapshot.state.records) {
      field(record.id);
      field(record.title);
      field(record.body);
      values.push(record.labels.length);
      for (const label of record.labels) field(label);
      values.push(record.archived ? 1 : 0);
    }
    const exported = await this.execute(values, identity);
    let cursor = 99;
    const next = () => {
      const value = exported[cursor++];
      if (value === undefined) throw new Error("Truncated compiled synthetic state export");
      return value;
    };
    const text = () => {
      const length = next();
      const bytes = exported.slice(cursor, cursor + length);
      cursor += length;
      return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes));
    };
    const records = Array.from({ length: exported[98] ?? 0 }, () => {
      const id = text();
      const title = text();
      const body = text();
      const labels = Array.from({ length: next() }, () => text());
      return { id, title, body, labels, archived: next() === 1 };
    });
    const restored = applicationSnapshotSchema.parse({
      version: exported[0],
      revision: exported[1],
      committeeId: Buffer.from(exported.slice(66, 98)).toString("hex"),
      state: { schema: "nexnet.synthetic.records", version: 1, records },
    });
    if (cursor !== exported.length || JSON.stringify(restored) !== JSON.stringify(snapshot))
      throw new Error("Compiled synthetic state differs from semantic snapshot");
    return restored;
  }
}
