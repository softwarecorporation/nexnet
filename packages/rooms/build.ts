import { dirname, join, relative, resolve } from "node:path";
import { mkdir, rm } from "node:fs/promises";
import { generateDtsBundle } from "dts-bundle-generator";
import { z } from "zod";

const root = resolve(import.meta.dir, "../..");
const output = join(import.meta.dir, "dist");
const entry = join(import.meta.dir, "src/browser.ts");
const bundle = await Bun.build({
  entrypoints: [entry],
  target: "browser",
  format: "esm",
  minify: true,
  metafile: true,
});
if (!bundle.success || !bundle.metafile || bundle.outputs.length !== 1)
  throw new Error(`Room library build failed: ${bundle.logs.join("\n")}`);

const packages = new Map<string, string>();
const sourceHash = new Bun.CryptoHasher("sha256");
const manifest = z.object({ name: z.string(), version: z.string(), license: z.string().optional() });
for (const input of Object.keys(bundle.metafile.inputs).sort()) {
  const path = resolve(input);
  sourceHash.update(relative(root, path)).update(await Bun.file(path).arrayBuffer());
  let directory = dirname(path);
  while (directory !== dirname(directory)) {
    const file = Bun.file(join(directory, "package.json"));
    if (await file.exists()) {
      const parsed = manifest.safeParse(await file.json());
      if (parsed.success) {
        const pkg = parsed.data;
        const key = `${pkg.name}@${pkg.version}`;
        if (!packages.has(key)) {
          const license = pkg.license ?? (pkg.name.startsWith("@nexnet/") ? "ISC" : "unknown");
          if (!["ISC", "MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause"].includes(license))
            throw new Error(`Review the license for ${key}: ${license}`);
          const files = (
            await Array.fromAsync(
              new Bun.Glob("{LICENSE*,LICENCE*,license*,COPYING*}").scan({ cwd: directory, onlyFiles: true }),
            )
          ).sort();
          const licenseFile = files[0]
            ? join(directory, files[0])
            : pkg.name.startsWith("@nexnet/")
              ? join(root, "LICENSE")
              : null;
          if (!licenseFile) throw new Error(`Missing license for ${key}`);
          packages.set(key, await Bun.file(licenseFile).text());
        }
        break;
      }
    }
    directory = dirname(directory);
  }
}
const [declarations] = generateDtsBundle(
  [
    {
      filePath: entry,
      libraries: {
        inlinedLibraries: ["@nexnet/chain", "@nexnet/crypto", "@nexnet/protocol", "@nexnet/types", "zod", "viem"],
      },
      output: { sortNodes: true },
    },
  ],
  { preferredConfigPath: join(import.meta.dir, "tsconfig.build.json") },
);
if (!declarations || /(?:from|import\s*\()\s*["']@nexnet\//.test(declarations))
  throw new Error("Room declarations still require unpublished workspace packages");

const pkg = manifest.parse(await Bun.file(join(import.meta.dir, "package.json")).json());
const notices = [...packages]
  .sort(([a], [b]) => a.localeCompare(b))
  .map(([key, text]) => `${key}\n${"=".repeat(key.length)}\n\n${text}`)
  .join("\n\n");
const code = `/*! Third-party licenses: ./THIRD_PARTY_LICENSES.txt */\n${await bundle.outputs[0]!.text()}`;
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
await Promise.all([
  Bun.write(join(output, "nexnet-rooms.js"), code),
  Bun.write(join(output, "nexnet-rooms.d.ts"), declarations),
  Bun.write(join(output, "THIRD_PARTY_LICENSES.txt"), notices),
  Bun.write(join(output, "LICENSE"), Bun.file(join(root, "LICENSE"))),
  Bun.write(join(output, "README.md"), Bun.file(join(import.meta.dir, "README.md"))),
  Bun.write(
    join(output, "package.json"),
    JSON.stringify(
      {
        ...pkg,
        license: "ISC",
        type: "module",
        private: true,
        main: "./nexnet-rooms.js",
        types: "./nexnet-rooms.d.ts",
        exports: Object.fromEntries(
          [".", "./embed", "./browser"].map((key) => [
            key,
            { types: "./nexnet-rooms.d.ts", import: "./nexnet-rooms.js", default: "./nexnet-rooms.js" },
          ]),
        ),
        files: ["nexnet-rooms.js", "nexnet-rooms.d.ts", "LICENSE", "THIRD_PARTY_LICENSES.txt", "manifest.json"],
      },
      null,
      2,
    ) + "\n",
  ),
  Bun.write(
    join(output, "manifest.json"),
    JSON.stringify(
      {
        sourceSha256: sourceHash.digest("hex"),
        bundleSha256: new Bun.CryptoHasher("sha256").update(code).digest("hex"),
        declarationsSha256: new Bun.CryptoHasher("sha256").update(declarations).digest("hex"),
        packages: [...packages.keys()].sort(),
      },
      null,
      2,
    ) + "\n",
  ),
]);
console.log("Built self-contained room module, declarations, licenses, and local package metadata");
