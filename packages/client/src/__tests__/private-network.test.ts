import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import { connect, type Socket } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { generateSigningKeyPair } from "@nexnet/crypto";
import { ChainNode, Inauguration } from "@nexnet/chain/node";
import { createTorNetwork } from "../tor-network.js";

const relayModule = "../../../relay-standalone/src/index.ts";
const presenceModule = "../../../../workers/presence/src/index.ts";
const discoveryModule = "../../../../workers/discovery/src/index.ts";
const binary = process.env.NEXNET_IN_BINARY ?? Bun.which("in");

test("private routing rejects non-loopback proxies and unsafe endpoint schemes", async () => {
  for (const proxy of [
    "",
    "http://remote.example:9080",
    "https://127.0.0.1:9080",
    "socks5://127.0.0.1:9050",
    "http://127.0.0.1:9080/path",
    "http://user:pass@127.0.0.1:9080",
    "http://127.0.0.1:9080/?x=1",
  ])
    expect(() => createTorNetwork(proxy)).toThrow();
  const privateNetwork = createTorNetwork("http://127.0.0.1:9080");
  expect(privateNetwork.mode).toBe("private");
  expect(() => privateNetwork.webSocket("ws://example.com")).toThrow("WSS");
  await expect(async () => privateNetwork.fetch("http://example.com")).toThrow("HTTPS");
});

test("real TLS services, encrypted DMs and chain traffic use CONNECT without DNS or NO_PROXY bypass", async () => {
  const work = process.env.NEXNET_TEST_WORK_DIR ?? resolve(import.meta.dir, "../../../../../private-network-tests");
  mkdirSync(work, { recursive: true });
  const directory = mkdtempSync(join(work, "private-network-"));
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const certificate = Bun.spawnSync(
    [
      "sh",
      "-c",
      "cat | openssl req -x509 -key /dev/stdin -days 1 -subj /CN=nexnet-test.invalid -addext subjectAltName=DNS:nexnet-test.invalid,DNS:localhost,IP:127.0.0.1",
    ],
    { stdin: Buffer.from(privateKey) },
  );
  expect(certificate.exitCode).toBe(0);
  const cert = certificate.stdout.toString();
  const caPath = join(directory, "ca.pem");
  writeFileSync(caPath, cert);
  const tls = { key: privateKey, cert };
  const node = binary
    ? await ChainNode.open({
        database: ":memory:",
        network: "private-network-test",
        owner: null,
        validatorSecret: generateSigningKeyPair().secretKey,
        inauguration: new Inauguration(binary, directory),
      })
    : null;
  const { createRelay } = await import(relayModule);
  const relay = createRelay().listen({ hostname: "127.0.0.1", port: 0, tls });
  const { default: presenceWorker, PresenceTracker } = await import(presenceModule);
  const { default: discoveryWorker, DiscoveryIndex } = await import(discoveryModule);
  const stored = new Map<string, unknown>();
  const state = {
    storage: {
      get: async (key: string) => stored.get(key),
      put: async (key: string, value: unknown) => void stored.set(key, value),
      delete: async (key: string) => stored.delete(key),
      list: async () => stored,
    },
  };
  const tracker = new PresenceTracker(state, {});
  const discovery = new DiscoveryIndex(state, {});
  const bindings = {
    PRESENCE: {
      idFromName: () => "global",
      get: () => ({ fetch: (input: RequestInfo, init?: RequestInit) => tracker.fetch(new Request(input, init)) }),
    },
    DISCOVERY: {
      idFromName: () => "global",
      get: () => ({ fetch: (input: RequestInfo, init?: RequestInit) => discovery.fetch(new Request(input, init)) }),
    },
  };
  const requests: string[] = [];
  let directProbes = 0;
  const services = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls,
    fetch: (request): Response | Promise<Response> => {
      expect(request.headers.get("proxy-authorization")).toBeNull();
      const path = new URL(request.url).pathname;
      requests.push(`${request.method} ${path}`);
      if (path === "/direct-probe") {
        directProbes++;
        return new Response("Must not be requested");
      }
      if (path === "/health") return new Response("healthy");
      if (path === "/redirect") return Response.redirect(`https://localhost:${services.port}/direct-probe`);
      if (path.startsWith("/v1/")) return node?.fetch(request) ?? new Response("No test compiler", { status: 503 });
      return path.startsWith("/discovery/")
        ? discoveryWorker.fetch(request, bindings)
        : presenceWorker.fetch(request, bindings);
    },
  });
  const allowedPorts = new Set([services.port, relay.server!.port]);
  const tunnels: Array<{ target: string; isolation: string | undefined }> = [];
  const sockets = new Set<Socket>();
  const proxy = createServer((_request, response) => {
    response.writeHead(405).end();
  });
  proxy.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  proxy.on("connect", (request, socket, head) => {
    const target = new URL(`http://${request.url}`);
    if (
      !["nexnet-test.invalid", "wrong-cert.invalid", "localhost"].includes(target.hostname) ||
      !allowedPorts.has(Number(target.port))
    ) {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    tunnels.push({ target: request.url!, isolation: request.headers["proxy-authorization"] });
    const upstream = connect(Number(target.port), "127.0.0.1");
    sockets.add(upstream);
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
    socket.on("close", () => upstream.destroy());
    upstream.on("close", () => {
      sockets.delete(upstream);
      socket.destroy();
    });
    upstream.once("connect", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const address = proxy.address();
  if (!address || typeof address === "string") throw new Error("Missing CONNECT proxy address");
  const unavailable = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const unavailableProxy = unavailable.url.origin;
  await unavailable.stop(true);
  try {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures/private-peer.ts")], {
      cwd: resolve(import.meta.dir, "../.."),
      env: {
        ...process.env,
        NODE_EXTRA_CA_CERTS: caPath,
        NO_PROXY: "*",
        no_proxy: "*",
        NEXNET_CHAIN_ENDPOINT: node ? `https://nexnet-test.invalid:${services.port}` : undefined,
        NEXNET_CHAIN_GENESIS: node ? JSON.stringify(node.genesis) : undefined,
        NEXNET_PRIVATE_TEST: JSON.stringify({
          proxy: `http://127.0.0.1:${address.port}`,
          unavailableProxy,
          services: `https://nexnet-test.invalid:${services.port}`,
          relay: `wss://nexnet-test.invalid:${relay.server!.port}`,
          directProbe: `https://localhost:${services.port}/direct-probe`,
          storage: directory,
        }),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" });
    expect(JSON.parse(stdout)).toMatchObject({
      ok: true,
      chain: node !== null,
      received: ["Encrypted over the private connection", "After reconnect", "Fresh prekey lookup"],
    });
    expect(directProbes).toBe(0);
    expect(tunnels.some((t) => t.target === `nexnet-test.invalid:${relay.server!.port}`)).toBe(true);
    expect(tunnels.every((t) => t.isolation?.startsWith("Basic "))).toBe(true);
    expect(new Set(tunnels.map((t) => t.isolation)).size).toBe(2);
    expect(requests).toContain("POST /prekeys/publish");
    expect(requests.some((path) => path.startsWith("GET /prekeys/"))).toBe(true);
    expect(requests).toContain("POST /discovery/profile");
    expect(requests).toContain("POST /discovery/search/interest");
    if (node) {
      expect(requests).toContain("GET /v1/chain/info");
      expect(requests).toContain("POST /v1/chain/transactions");
    }
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => proxy.close((error) => (error ? reject(error) : resolve())));
    await services.stop(true);
    await relay.stop(true);
    await node?.close();
    rmSync(directory, { recursive: true, force: true });
  }
}, 30_000);
