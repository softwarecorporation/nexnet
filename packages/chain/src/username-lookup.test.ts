import { expect, test } from "bun:test";
import { z } from "zod";
import { resolve } from "node:path";
import { generateSigningKeyPair, sign } from "@nexnet/crypto";
import { toHex } from "@nexnet/protocol";
import { NexnetChain } from "./client.js";
import { CommitteeNode } from "./committee-node.js";
import { InaugurationConsensusApplication } from "./consensus-node.js";
import { committeeGenesisSchema, finalitySchema } from "./consensus-protocol.js";
import { Inauguration } from "./inauguration.js";
import { commandSchema, identityOf, signingMessage, type Command } from "./protocol.js";
import { usernameProofSchema } from "./usernames.js";

const binary = process.env.NEXNET_IN_BINARY ?? Bun.which("in");
test.skipIf(!binary)(
  "username light lookups use finalized committee state and reject insufficient finality, corruption and replay",
  async () => {
    const inauguration = new Inauguration(
      binary!,
      process.env.NEXNET_TEST_WORK_DIR ?? resolve(import.meta.dir, "../../../../chain-tests"),
    );
    const keys = Array.from({ length: 4 }, () => generateSigningKeyPair());
    const wallet = generateSigningKeyPair();
    const signer = { kind: "ed25519" as const, publicKey: toHex(wallet.publicKey) };
    const genesis = {
      version: 2 as const,
      network: "username-light-committee",
      epoch: 0,
      owner: null,
      application: inauguration.applicationHash,
      initialStateRoot: InaugurationConsensusApplication.initialStateRoot,
      validators: keys.map((key) => ({ publicKey: toHex(key.publicKey), power: 1 })),
    };
    let now = Date.now() - 8 * 86_400_000;
    const nodes: CommitteeNode[] = [];
    const servers = keys.map((_, index) =>
      Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => nodes[index]!.fetch(request) }),
    );
    let mode: "normal" | "quorum" | "corrupt" | "replay" = "normal";
    let replay: unknown;
    const requests: string[] = [];
    const proxy = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        requests.push(path);
        if (path.endsWith("/blocks")) return new Response(null, { status: 503 });
        if (mode === "replay") return Response.json(replay);
        const response = await nodes[0]!.fetch(request);
        const value = z
          .object({ genesis: committeeGenesisSchema, finality: finalitySchema.nullable(), proof: usernameProofSchema })
          .parse(await response.json());
        if (!value.finality) replay = structuredClone(value);
        if (mode === "quorum" && value.finality) value.finality.qc.votes = value.finality.qc.votes.slice(0, 2);
        if (mode === "corrupt") value.proof.dataRoot = "0".repeat(64);
        return Response.json(value);
      },
    });
    try {
      for (const [index, key] of keys.entries())
        nodes[index] = await CommitteeNode.open({
          genesis,
          secretKey: key.secretKey,
          database: ":memory:",
          inauguration,
          now: () => now,
          network: {
            peers: keys.flatMap((other, peer) =>
              index === peer ? [] : [{ validator: toHex(other.publicKey), url: servers[peer]!.url.origin }],
            ),
            blockMs: 0,
            pollMs: 20,
            timeoutMs: 10_000,
          },
        });
      const light = new NexnetChain({ url: proxy.url.origin, genesis });
      expect((await light.lookupUsername("max")).identity).toBeNull();
      const writer = new NexnetChain({ url: servers[0]!.url.origin, genesis });
      let nonce = 0;
      async function write(action: Command["action"]) {
        const command = commandSchema.parse({
          version: 1,
          chainId: writer.id,
          signer,
          nonce: ++nonce,
          createdAt: now,
          action,
        });
        return writer.submit({
          command,
          signature: toHex(sign(wallet.secretKey, new TextEncoder().encode(signingMessage(command)))),
        });
      }
      for (const node of nodes) node.start();
      await write({ type: "identity.register" });
      now += 7 * 86_400_000;
      await write({ type: "username.register", username: "max" });
      const answer = await light.lookupUsername("max");
      expect(answer.identity).toBe(identityOf(signer));
      expect(answer.checkpoint.height).toBeGreaterThan(0);
      expect((await light.lookupUsername("other_name")).identity).toBeNull();
      expect(light.checkpoint().height).toBe(0);
      expect(requests.every((path) => path.startsWith("/v2/chain/usernames/"))).toBe(true);
      mode = "quorum";
      await expect(light.lookupUsername("max")).rejects.toThrow("finality proof");
      mode = "corrupt";
      await expect(light.lookupUsername("max")).rejects.toThrow("finalized state");
      mode = "replay";
      await expect(light.lookupUsername("max")).rejects.toThrow("rolled back");
      mode = "normal";
      expect((await light.lookupUsername("max")).identity).toBe(identityOf(signer));
    } finally {
      await proxy.stop(true);
      for (const node of nodes) await node.close();
      for (const server of servers) await server.stop(true);
      wallet.secretKey.fill(0);
      for (const key of keys) key.secretKey.fill(0);
    }
  },
  60_000,
);
