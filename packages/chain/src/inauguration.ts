import { readFileSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { digest } from "./protocol.js";

const application = fileURLToPath(new URL("../../../chain/execute.in", import.meta.url));
const rules = fileURLToPath(new URL("../../../chain/rules.in", import.meta.url));

/** Actual .in execution is required for live submission and historical replay. */
export class Inauguration {
  private readonly source = readFileSync(application, "utf8");
  private readonly rulesSource = readFileSync(rules, "utf8");
  readonly applicationHash = digest("nexnet chain application v2", [this.source, this.rulesSource, "state-merkle-v2"]);
  constructor(
    private readonly binary: string,
    private readonly workDir: string,
  ) {
    if (!Bun.which(binary)) throw new Error("Build inauguration and set NEXNET_IN_BINARY to its in executable");
    if (!this.source.startsWith('import "./rules.in";\n')) throw new Error("Unexpected chain application imports");
    mkdirSync(workDir, { recursive: true });
  }

  async apply(facts: readonly number[]): Promise<void> {
    if (facts.length !== 14 || facts.some((n) => !Number.isSafeInteger(n) || n < 0))
      throw new Error("Invalid .in application input");
    const dir = mkdtempSync(join(this.workDir, "apply-"));
    const entry = join(dir, "apply.in");
    writeFileSync(
      entry,
      `${this.rulesSource}\n${this.source.slice('import "./rules.in";\n'.length)}\nfn main() -> Int { return chain_apply(${facts.join(", ")}); }\n`,
    );
    const child = Bun.spawn([this.binary, "execute", "--verbose", entry], { stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => child.kill(), 15_000);
    try {
      const [status, output, errors] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      const codes = [...`${output}\n${errors}`.matchAll(/Execution completed with result: Int\((\d+)\)/g)];
      if (codes.length !== 1) throw new Error(`inauguration execution failed (${status}): ${errors.slice(0, 400)}`);
      const code = Number(codes[0]?.[1]);
      if (code !== 0) throw new RuleError(code);
      if (status !== 0) throw new Error(`inauguration process failed (${status})`);
    } finally {
      clearTimeout(timer);
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

export class RuleError extends Error {
  constructor(readonly code: number) {
    super(`Chain application rejected transaction (rule ${code})`);
  }
}
