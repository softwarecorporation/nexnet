import { z } from "zod";
import { fromHex } from "@nexnet/protocol";
import { CommitteeNode } from "./committee-node.js";
import { committeeGenesisSchema } from "./consensus-protocol.js";
import { Inauguration } from "./inauguration.js";
import { hex32 } from "./protocol.js";

const parsed = z
  .object({
    NEXNET_CHAIN_MODE: z.literal("fixed-committee-experimental"),
    NEXNET_CHAIN_DATABASE: z.string().min(1),
    NEXNET_COMMITTEE_GENESIS: z.string().min(1),
    NEXNET_COMMITTEE_PEERS: z.string().min(1),
    NEXNET_VALIDATOR_SECRET: hex32,
    NEXNET_IN_BINARY: z.string().min(1),
    NEXNET_IN_WORK_DIR: z.string().min(1),
    HOST: z.string().default("127.0.0.1"),
    PORT: z.coerce.number().int().min(0).max(65535).default(8798),
  })
  .safeParse(process.env);
if (!parsed.success)
  throw new Error(
    `Invalid committee configuration: ${parsed.error.issues.map((issue) => issue.path.join(".")).join(", ")}`,
  );
const config = parsed.data;
const secret = fromHex(config.NEXNET_VALIDATOR_SECRET);
const node = await CommitteeNode.open({
  database: config.NEXNET_CHAIN_DATABASE,
  genesis: committeeGenesisSchema.parse(JSON.parse(config.NEXNET_COMMITTEE_GENESIS)),
  secretKey: secret,
  inauguration: new Inauguration(config.NEXNET_IN_BINARY, config.NEXNET_IN_WORK_DIR),
  network: {
    peers: z
      .array(z.object({ validator: hex32, url: z.string().url() }).strict())
      .parse(JSON.parse(config.NEXNET_COMMITTEE_PEERS)),
    onError: (error) =>
      process.stderr.write(
        `${JSON.stringify({ event: "committee.error", message: error instanceof Error ? error.message : "Peer operation failed" })}\n`,
      ),
  },
});
const server = Bun.serve({
  hostname: config.HOST,
  port: config.PORT,
  maxRequestBodySize: 16_384,
  idleTimeout: 30,
  fetch: (request) => node.fetch(request),
});
node.start();
process.stdout.write(
  `${JSON.stringify({ event: "committee.started", mode: "fixed-committee-experimental", chainId: node.consensus.committee.id, port: server.port })}\n`,
);
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, async () => {
    await server.stop(true);
    await node.close();
    secret.fill(0);
  });
