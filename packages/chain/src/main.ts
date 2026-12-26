import { z } from "zod";
import { fromHex } from "@nexnet/protocol";
import { ChainNode } from "./node.js";
import { Inauguration } from "./inauguration.js";

const env = z
  .object({
    NEXNET_CHAIN_MODE: z.literal("single-validator-development"),
    NEXNET_CHAIN_DATABASE: z.string().min(1),
    NEXNET_CHAIN_NETWORK: z.string().min(1),
    NEXNET_VALIDATOR_SECRET: z.string().regex(/^[0-9a-f]{64}$/),
    NEXNET_IN_BINARY: z.string().min(1),
    NEXNET_IN_WORK_DIR: z.string().min(1),
    NEXNET_OWNER_IDENTITY: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    PORT: z.coerce.number().int().min(0).max(65535).default(8798),
    HOST: z.string().default("127.0.0.1"),
  })
  .safeParse(process.env);
if (!env.success)
  throw new Error(`Invalid chain configuration: ${env.error.issues.map((issue) => issue.path.join(".")).join(", ")}`);
const config = env.data;
const secret = fromHex(config.NEXNET_VALIDATOR_SECRET);
const node = await ChainNode.open({
  database: config.NEXNET_CHAIN_DATABASE,
  network: config.NEXNET_CHAIN_NETWORK,
  owner: config.NEXNET_OWNER_IDENTITY ?? null,
  validatorSecret: secret,
  inauguration: new Inauguration(config.NEXNET_IN_BINARY, config.NEXNET_IN_WORK_DIR),
});
const server = Bun.serve({
  hostname: config.HOST,
  port: config.PORT,
  maxRequestBodySize: 16_384,
  idleTimeout: 30,
  fetch: (req) => node.fetch(req),
});
process.stdout.write(
  `${JSON.stringify({ event: "chain.started", mode: "single-validator-development", chainId: node.chainId, genesis: node.genesis, port: server.port })}\n`,
);
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, async () => {
    await server.stop(true);
    await node.close();
    secret.fill(0);
  });
