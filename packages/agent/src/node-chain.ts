import { readFileSync } from "node:fs";
import { NexnetChain } from "@nexnet/chain";
import { hex32 } from "@nexnet/chain/protocol";
import { parseSshPublicKey, sshFingerprint } from "@nexnet/protocol";
import { RoomSession } from "@nexnet/rooms";
import { createChainBridge } from "./chain.js";
import { AgentError } from "./errors.js";
import { locateSshKey, sshSigner } from "./node-platform.js";

/** Resolve an operator-selected credential without loading or creating a root wallet. */
export function nativeChainCredential(env: Record<string, string | undefined> = process.env) {
  const identity = env.NEXNET_IDENTITY === undefined ? null : hex32.parse(env.NEXNET_IDENTITY);
  const location = Bun.which("ssh-keygen") ? locateSshKey(env) : null;
  if (!identity || !location) return null;
  const publicKey = parseSshPublicKey(readFileSync(location.publicPath, "utf8"));
  const signer = sshSigner(location, env);
  return {
    identity,
    authorization: {
      kind: "ssh" as const,
      credentialId: sshFingerprint(publicKey),
      sign: async (challenge: Uint8Array) => (await signer(challenge)).signature,
    },
  };
}

/** Native hosts reauthenticate an existing chain identity; they never create a root wallet. */
export async function serveChainStdio(
  chain: NexnetChain,
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const credential = nativeChainCredential(env);
  const bridge = createChainBridge(
    {
      chain,
      methods: () => (credential ? ["ssh"] : []),
      async connect(method, signal) {
        if (method !== "ssh" || !credential)
          throw new AgentError("unconfigured", "Set NEXNET_IDENTITY and a wallet-approved NEXNET_SSH_KEY");
        return {
          session: await RoomSession.connectWithCredential(chain, {
            ...credential,
            signal,
          }),
          walletAddress: null,
        };
      },
    },
    (frame) => {
      process.stdout.write(frame.slice("@@nexnet ".length));
    },
  );
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  bridge.feed(encoder.encode("@@nexnet "));
  try {
    for await (const chunk of Bun.stdin.stream()) {
      const text = decoder.decode(chunk, { stream: true });
      bridge.feed(encoder.encode(text.replaceAll("\n", "\n@@nexnet ")));
    }
    await bridge.drain();
  } finally {
    bridge.close();
  }
}
