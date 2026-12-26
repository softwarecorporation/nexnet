import { expect, test } from "bun:test";
import { z } from "zod";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { generateSigningKeyPair, sign } from "@nexnet/crypto";
import { toHex } from "@nexnet/protocol";
import { CommitteeNode } from "@nexnet/chain/committee";
import { Inauguration } from "@nexnet/chain/node";
import { NexnetChain, RoomSession, type RootSigner } from "./index.js";
import { Committee, finalitySchema } from "@nexnet/chain/consensus";
import { InaugurationConsensusApplication } from "@nexnet/chain/consensus/node";
import { relayRegistrationMessage } from "@nexnet/chain/protocol";

const binary = process.env.NEXNET_IN_BINARY ?? Bun.which("in");
test.skipIf(!binary)(
  "room sessions use wallet authorization, gossiped transactions and committee finality",
  async () => {
    const root = process.env.NEXNET_TEST_WORK_DIR ?? resolve(import.meta.dir, "../../../../chain-tests");
    mkdirSync(root, { recursive: true });
    const directory = mkdtempSync(join(root, "committee-rooms-"));
    const inauguration = new Inauguration(binary!, directory);
    const keys = Array.from({ length: 4 }, () => generateSigningKeyPair());
    const genesis = {
      version: 2 as const,
      network: "committee-rooms",
      epoch: 0,
      owner: null,
      application: inauguration.applicationHash,
      initialStateRoot: InaugurationConsensusApplication.initialStateRoot,
      validators: keys.map((key) => ({ publicKey: toHex(key.publicKey), power: 1 })),
    };
    // A mismatched application cannot enter even the empty network.
    expect(
      () => new InaugurationConsensusApplication({ ...genesis, application: "0".repeat(64) }, inauguration),
    ).toThrow();
    const nodes: CommitteeNode[] = [];
    let tamper = false;
    const servers = keys.map((_, i) =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: async (request) => {
          const response = await nodes[i]!.fetch(request);
          if (tamper && new URL(request.url).pathname === "/v2/chain/info") {
            const info = z.record(z.unknown()).parse(await response.json());
            const proof = finalitySchema.parse(info.proof);
            proof.qc.votes = proof.qc.votes.slice(0, 2);
            info.proof = proof;
            return Response.json(info);
          }
          return response;
        },
      }),
    );
    try {
      for (const [i, key] of keys.entries())
        nodes[i] = await CommitteeNode.open({
          genesis,
          secretKey: key.secretKey,
          database: join(directory, `${i}.sqlite`),
          inauguration,
          network: {
            peers: keys.flatMap((other, j) =>
              i === j ? [] : [{ validator: toHex(other.publicKey), url: servers[j]!.url.origin }],
            ),
            blockMs: 0,
            pollMs: 20,
            timeoutMs: 10_000,
            requestMs: 5000,
          },
        });
      for (const node of nodes) node.start();
      function wallet(): RootSigner {
        const key = generateSigningKeyPair();
        return {
          account: { kind: "ed25519", publicKey: toHex(key.publicKey) },
          sign: async (message) => toHex(sign(key.secretKey, new TextEncoder().encode(message))),
        };
      }
      const first = new NexnetChain({ url: servers[0]!.url.origin, genesis });
      const second = new NexnetChain({ url: servers[3]!.url.origin, genesis });
      const [alice, bob] = await Promise.all([
        RoomSession.connect(first, wallet()),
        RoomSession.connect(second, wallet()),
      ]);
      try {
        for (const node of nodes) await node.network.stop();
        const posting = Promise.all([
          alice.post("public", "First committee room post"),
          bob.post("public", "Another wallet's committee post"),
        ]);
        for (let attempts = 0; attempts < 100; attempts++) {
          if (nodes.reduce((count, node) => count + node.pending().length, 0) >= 2) break;
          await Bun.sleep(10);
        }
        expect(nodes.reduce((count, node) => count + node.pending().length, 0)).toBeGreaterThanOrEqual(2);
        // Put both writes in every candidate's queue before resuming, regardless of the next leader.
        // Network propagation itself does not promise same-block batching.
        const queued = nodes.flatMap((node) => node.pending());
        for (const node of nodes) for (const transaction of queued) await node.submit(transaction);
        for (const node of nodes) node.start();
        const posts = await posting;
        expect(posts[0]!.height).toBe(posts[1]!.height);
        expect(posts.map((post) => post.identity)).toEqual([alice.identity, bob.identity]);
        expect(new Set(posts.map((post) => post.id)).size).toBe(2);
        await first.sync();
        expect(
          first
            .messages("public")
            .map((post) => post.text)
            .sort(),
        ).toEqual(posts.map((post) => post.text).sort());
        expect(first.identity(alice.identity)).not.toBeNull();
        const groupId = "17".repeat(32);
        await alice.registerGroup(groupId);
        const relay = generateSigningKeyPair();
        const registration = {
          publicKey: toHex(relay.publicKey),
          protocols: ["nexnet/1"],
          endpoints: ["wss://relay.example"],
          sourceCommit: "6".repeat(40),
          buildHash: "7".repeat(64),
          binaryChecksum: "8".repeat(64),
          publicRoomRetentionMs: 86_400_000,
        };
        await alice.registerRelay(
          registration,
          toHex(sign(relay.secretKey, relayRegistrationMessage(first.id, alice.identity, registration))),
        );
        await second.sync();
        expect(second.groupCreator(groupId)).toBe(alice.identity);
        expect(second.relays()).toMatchObject([{ registration, operator: alice.identity, active: true }]);
        await alice.unregisterRelay(registration.publicKey);
        await second.sync();
        expect(second.relays()).toEqual([]);
        expect(second.relay(registration.publicKey)).toMatchObject({ operator: alice.identity, active: false });
        const proof = nodes[0]!.consensus.finality();
        expect(new Committee(genesis).verifyFinality(proof)).toBe(true);
        tamper = true;
        const checkpoint = first.checkpoint();
        await expect(first.sync()).rejects.toThrow("finality proof");
        expect(first.checkpoint()).toEqual(checkpoint);
        tamper = false;
        await first.sync();
      } finally {
        alice.disconnect();
        bob.disconnect();
      }
    } finally {
      for (const node of nodes) await node.close();
      for (const server of servers) await server.stop(true);
      rmSync(directory, { recursive: true, force: true });
    }
  },
  120_000,
);
