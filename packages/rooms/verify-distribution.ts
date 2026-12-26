import { on, once } from "node:events";
import { cp, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";

const root = resolve(import.meta.dir, "../..");
const scratch = process.env.NEXNET_TEST_WORK_DIR ?? join(root, ".amp/in/orb-backup");
await mkdir(scratch, { recursive: true });
const directory = await mkdtemp(join(scratch, "rooms-consumer-"));
async function run(command: string[], cwd: string): Promise<string> {
  const process = Bun.spawn(command, { cwd, stdout: "pipe", stderr: "pipe" });
  const [status, output, errors] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ]);
  if (status) throw new Error(`${command.join(" ")} failed (${status}):\n${output}\n${errors}`);
  return output;
}

async function verifyAccessibility(browser: (...args: string[]) => Promise<string>) {
  const snapshot = await browser("snapshot");
  for (const room of ["garden", "workshop"]) {
    for (const name of [
      `region "#${room}"`,
      `log "Public posts in #${room}"`,
      `button "Refresh #${room}"`,
      `status "Status for #${room}"`,
      `"Your username #${room}"`,
    ]) {
      if (!snapshot.includes(name)) throw new Error(`Missing from Chromium's accessibility tree: ${name}\n${snapshot}`);
    }
  }
  const audit = z
    .object({
      data: z.object({
        axeVersion: z.string(),
        violations: z.array(z.object({ id: z.string(), help: z.string() })),
        incomplete: z.array(z.object({ id: z.string() })),
      }),
    })
    .parse(JSON.parse(await browser("a11y", "--json"))).data;
  if (audit.violations.length) throw new Error(JSON.stringify(audit.violations));
  console.log(
    `Distinct room names in Chromium. axe ${audit.axeVersion}: no violations, incomplete: ${JSON.stringify(audit.incomplete)}`,
  );
}

async function verifyKeys(browser: (...args: string[]) => Promise<string>, scenario: "keyboard" | "composer") {
  const step = z.discriminatedUnion("done", [
    z.object({
      done: z.literal(false),
      value: z.union([
        z.enum(["Tab", "Shift+Tab", "Enter", "Space", "audit"]),
        z.object({ insert: z.string().min(1) }),
        z.object({ room: z.enum(["garden", "workshop"]), status: z.string().min(1) }),
      ]),
    }),
    z.object({ done: z.literal(true), value: z.array(z.string()) }),
  ]);
  for (;;) {
    const result = step.parse(JSON.parse(await browser("eval", `globalThis.twoRoomFixture.${scenario}.next()`)));
    if (result.done) return result.value;
    if (result.value === "audit") {
      await verifyAccessibility(browser);
    } else if (typeof result.value === "string") {
      await browser("press", result.value);
    } else if ("insert" in result.value) {
      await browser("keyboard", "inserttext", result.value.insert);
    } else {
      const { room, status } = result.value;
      const tree = await browser("snapshot");
      const contents = tree.split(`status "Status for #${room}"`)[1]?.trimStart();
      if (!contents?.startsWith(`- StaticText "${status}"`))
        throw new Error(`Missing accessible status in #${room}: ${status}\n${tree}`);
      console.log(`Chromium status for #${room}: ${status}`);
    }
  }
}

async function verifyTouch(browser: (...args: string[]) => Promise<string>, page: string) {
  // A narrow viewport alone leaves touch support off. Use just this local
  // browser's DevTools channel, targeting the packaged file already open.
  const endpoint = new URL((await browser("get", "cdp-url")).trim());
  if (endpoint.protocol !== "ws:" || !["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname))
    throw new Error("Touch verification requires a local browser");
  const socket = new WebSocket(endpoint);
  try {
    const signal = AbortSignal.timeout(30000);
    await once(socket, "open", { signal });
    const replies = on(socket, "message", { signal, close: ["close", "error"] });
    const envelope = z.object({
      id: z.number().optional(),
      error: z.object({ message: z.string() }).optional(),
      result: z.unknown(),
    });
    let id = 0;
    const send = async (method: string, params: object, sessionId?: string): Promise<unknown> => {
      socket.send(JSON.stringify({ id: ++id, method, params, sessionId }));
      for (;;) {
        const reply = await replies.next();
        if (reply.done) throw new Error(`Browser closed during ${method}`);
        const message = envelope.parse(JSON.parse(reply.value[0].data));
        if (message.id !== id) continue;
        if (message.error) throw new Error(`${method}: ${message.error.message}`);
        return message.result;
      }
    };
    const { product } = z.object({ product: z.string() }).parse(await send("Browser.getVersion", {}));
    console.log(`Touch emulation in ${product}`);
    const { targetInfos } = z
      .object({ targetInfos: z.array(z.object({ targetId: z.string(), type: z.string(), url: z.string() })) })
      .parse(await send("Target.getTargets", {}));
    const target = targetInfos.find((item) => item.type === "page" && item.url === page);
    if (!target) throw new Error("Packaged host tab not found");
    const { sessionId } = z
      .object({ sessionId: z.string() })
      .parse(await send("Target.attachToTarget", { targetId: target.targetId, flatten: true }));
    const step = z.discriminatedUnion("done", [
      z.object({ done: z.literal(false), value: z.object({ x: z.number(), y: z.number(), dy: z.number() }) }),
      z.object({ done: z.literal(true), value: z.array(z.string()) }),
    ]);
    await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, sessionId);
    for (const [width, height] of [
      [390, 844],
      [320, 640],
    ]) {
      await send(
        "Emulation.setDeviceMetricsOverride",
        { width, height, mobile: true, deviceScaleFactor: 2 },
        sessionId,
      );
      await browser("reload");
      await browser(
        "wait",
        "--fn",
        `!!globalThis.twoRoomFixture && innerWidth === ${width} && innerHeight === ${height} && devicePixelRatio === 2`,
      );
      for (;;) {
        const result = step.parse(JSON.parse(await browser("eval", "globalThis.twoRoomFixture.touch.next()")));
        if (result.done) {
          console.log(`${width}px: ${result.value.length} touch checks passed:\n${result.value.join("\n")}`);
          break;
        }
        const { x, y, dy } = result.value;
        const input = (type: string, touchPoints: { x: number; y: number }[]) =>
          send("Input.dispatchTouchEvent", { type, touchPoints }, sessionId);
        await input("touchStart", [{ x, y }]);
        if (dy) {
          // Slow down before release to avoid flinging into the next gesture.
          for (let i = 1; i <= 10; i++) {
            await Bun.sleep(16);
            await input("touchMove", [{ x, y: Math.round(y + dy * (1 - (1 - i / 10) ** 2)) }]);
          }
        }
        await input("touchEnd", []);
      }
    }
  } finally {
    socket.close();
  }
}

try {
  await run([process.execPath, "build.ts"], import.meta.dir);
  await run(
    [process.execPath, "pm", "pack", "--ignore-scripts", "--destination", directory],
    join(import.meta.dir, "dist"),
  );
  const [archive, extra] = (await readdir(directory)).filter((file) => file.endsWith(".tgz"));
  if (!archive || extra) throw new Error("Expected one room package archive");
  await Bun.write(
    join(directory, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      dependencies: { "@nexnet/rooms": `file:${join(directory, archive)}` },
    }),
  );
  await run([process.execPath, "install", "--offline", "--ignore-scripts"], directory);
  await Bun.write(
    join(directory, "consumer.mjs"),
    `
    import { NexnetChain, RoomSession, ethereumWallet, registerBrowserPasskey, connectBrowserPasskey } from '@nexnet/rooms';
    import { mountNexnetRoom } from '@nexnet/rooms/embed';
    import * as browser from '@nexnet/rooms/browser';
    for (const value of [NexnetChain, RoomSession, ethereumWallet, mountNexnetRoom, registerBrowserPasskey, connectBrowserPasskey]) {
      if (typeof value !== 'function') throw new Error('Missing distributed export');
    }
    if (browser.NexnetChain !== NexnetChain || browser.mountNexnetRoom !== mountNexnetRoom)
      throw new Error('Subpaths must share the same module instance');
  `,
  );
  await run(["node", "consumer.mjs"], directory);
  await Bun.write(
    join(directory, "consumer.ts"),
    `
    import { NexnetChain, RoomSession, ethereumWallet, registerBrowserPasskey, connectBrowserPasskey, type RootSigner, type CredentialAuthorization } from '@nexnet/rooms';
    import { mountNexnetRoom, type RoomOptions } from '@nexnet/rooms/embed';
    declare const genesis: ConstructorParameters<typeof NexnetChain>[0]['genesis'];
    declare const host: HTMLElement;
    declare const wallet: RootSigner;
    declare const authorization: CredentialAuthorization;
    const chain = new NexnetChain({ url: 'https://chain.example', genesis });
    const options: RoomOptions = { chain, room: 'my-service.chat', wallet: async () => wallet, passkeys: true };
    const widget = mountNexnetRoom(host, options);
    const session = await RoomSession.connect(chain, wallet);
    const credential = await registerBrowserPasskey(session);
    const browserSession = await connectBrowserPasskey(chain, session.identity, credential.id);
    const rootActions: boolean = browserSession.canManageIdentity;
    await session.post('my-service.chat', 'Typed outside the monorepo');
    const credentialSession = await RoomSession.connectWithCredential(chain, {
      identity: 'ab'.repeat(32), authorization, signal: new AbortController().signal,
    });
    await credentialSession.post('my-service.chat', 'Wallet-approved credential');
    // @ts-expect-error Public message bodies must be strings.
    await session.post('my-service.chat', 42);
    await ethereumWallet({ request: async () => [] });
    widget.destroy();
  `,
  );
  await Bun.write(
    join(directory, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        noEmit: true,
        strict: true,
        skipLibCheck: false,
        module: "esnext",
        moduleResolution: "bundler",
        target: "esnext",
        lib: ["esnext", "dom"],
        types: [],
      },
      files: ["consumer.ts"],
    }),
  );
  await run([process.execPath, join(root, "node_modules/typescript/bin/tsc"), "--project", "tsconfig.json"], directory);
  console.log("Room tarball installs offline, imports in Node, and typechecks without workspace dependencies");
  if (process.argv.includes("--browser")) {
    await cp(join(import.meta.dir, "examples/two-rooms"), join(directory, "host"), { recursive: true });
    await Bun.write(
      join(directory, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          noEmit: true,
          strict: true,
          skipLibCheck: false,
          module: "esnext",
          moduleResolution: "bundler",
          target: "esnext",
          lib: ["esnext", "dom"],
          types: [],
        },
        files: ["host/main.ts", "host/check.ts", "host/keyboard.ts", "host/touch.ts", "host/composer.ts"],
      }),
    );
    await run(
      [process.execPath, join(root, "node_modules/typescript/bin/tsc"), "--project", "tsconfig.json"],
      directory,
    );
    await run(
      [
        process.execPath,
        "build",
        "host/check.ts",
        "--target",
        "browser",
        "--outfile",
        "host/main.js",
        "--metafile=inputs.json",
      ],
      directory,
    );
    const { inputs } = z
      .object({ inputs: z.record(z.unknown()) })
      .parse(await Bun.file(join(directory, "inputs.json")).json());
    const modules = Object.keys(inputs).filter((path) => !path.startsWith("host/"));
    if (modules.length !== 1 || modules[0] !== "node_modules/@nexnet/rooms/nexnet-rooms.js")
      throw new Error(`The host must use only the installed room bundle: ${modules.join(", ")}`);
    console.log(`Host imports: ${Object.keys(inputs).join(", ")}`);
    const script = (await Bun.file(join(directory, "host/main.js")).text()).replaceAll("</script", "<\\/script");
    const html = (await Bun.file(join(directory, "host/index.html")).text()).replace(
      '<script type="module" src="./main.js"></script>',
      () => `<script type="module">${script}</script>`,
    );
    const output = process.env.NEXNET_EMBED_OUTPUT_DIR;
    if (output) {
      await mkdir(output, { recursive: true });
      await cp(join(directory, archive), join(output, archive));
    }
    const page = join(output ?? directory, "two-room-host.html");
    await Bun.write(page, html);
    const session = `nx-embed-${process.pid}`;
    const browser = (...args: string[]) => run(["agent-browser", "--session", session, ...args], directory);
    try {
      for (const width of [1280, 390]) {
        await browser("open", pathToFileURL(page).href);
        await browser("set", "viewport", String(width), "900", "2");
        await browser("wait", "--fn", "!!globalThis.twoRoomFixture");
        const lifecycle = z
          .array(z.string())
          .parse(JSON.parse(await browser("eval", "globalThis.twoRoomFixture.verify()")));
        console.log(`${width}px: ${lifecycle.length} lifecycle checks passed:\n${lifecycle.join("\n")}`);
        if (output) await browser("screenshot", "--full", join(output, `two-rooms-${width}.png`));
        await browser("reload");
        await browser("wait", "--fn", "!!globalThis.twoRoomFixture");
        await verifyAccessibility(browser);
        const checks = await verifyKeys(browser, "keyboard");
        console.log(`${width}px: ${checks.length} keyboard checks passed:\n${checks.join("\n")}`);
        if (output) await browser("screenshot", "--full", join(output, `two-rooms-focus-${width}.png`));
        if (width === 390) await browser("set", "viewport", "390", "844", "2");
        await browser("reload");
        await browser("wait", "--fn", "!!globalThis.twoRoomFixture");
        const composer = await verifyKeys(browser, "composer");
        console.log(`${width}px: ${composer.length} composer checks passed:\n${composer.join("\n")}`);
      }
      await verifyTouch(browser, pathToFileURL(page).href);
      console.log("Offline independent host passed two-room isolation and teardown/remount in Chromium");
    } finally {
      await browser("close");
    }
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
