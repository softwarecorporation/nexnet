import { z } from "zod";
import { signIdentityAuthJson, toHex, verifyIdentityAuthJson } from "@nexnet/protocol";
import type { NexnetClient } from "./client.js";

const id = z.string().regex(/^[0-9a-f]{64}$/);
const wire = z
  .string()
  .min(2)
  .max(131_072)
  .regex(/^(?:[0-9a-f]{2})+$/);
export const groupRequestSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("key_request") }).strict(),
  z
    .object({
      kind: z.literal("membership"),
      groupId: id,
      memberId: id,
      action: z.enum(["add", "remove"]),
      commit: wire,
      welcome: wire.optional(),
      keyPackage: wire.optional(),
    })
    .strict(),
  z.object({ kind: z.literal("message"), groupId: id, wire }).strict(),
]);
export const groupReplySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("key_package"), wire }).strict(),
  z.object({ kind: z.literal("accepted") }).strict(),
  z.object({ kind: z.literal("rejected"), message: z.string().max(160) }).strict(),
]);
const frameSchema = z
  .object({
    version: z.literal(1),
    from: id,
    to: id,
    nonce: id,
    issuedAt: z.number().int().nonnegative(),
    content: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("request"), request: groupRequestSchema }).strict(),
      z.object({ kind: z.literal("reply"), requestId: id, reply: groupReplySchema }).strict(),
    ]),
    auth: z.unknown(),
  })
  .strict();

export type GroupRequest = z.infer<typeof groupRequestSchema>;
export type GroupReply = z.infer<typeof groupReplySchema>;

/** Online, end-to-end authenticated MLS transport; relays only forward bounded frames. */
export class GroupTransport {
  private readonly pending = new Map<
    string,
    {
      peer: string;
      resolve: (reply: GroupReply) => void;
      reject: (error: Error) => void;
    }
  >();
  private receiving = Promise.resolve();
  private inbound = 0;

  constructor(
    private readonly client: NexnetClient,
    private readonly receive: (from: string, request: GroupRequest, nonce: string) => Promise<GroupReply>,
  ) {
    client.on("group_message", (message) => {
      if (this.inbound >= 32) return;
      this.inbound++;
      void this.handle(message)
        .catch(() => client.emit("error", { message: "Rejected invalid private group frame" }))
        .finally(() => {
          this.inbound--;
        });
    });
    client.on("disconnected", () => {
      for (const request of this.pending.values()) request.reject(new Error("Private group peer disconnected"));
      this.pending.clear();
    });
    client.on("closed", () => {
      for (const request of this.pending.values()) request.reject(new Error("Private group client closed"));
      this.pending.clear();
    });
  }

  private frame(
    to: string,
    content: z.infer<typeof frameSchema>["content"],
    nonce = toHex(crypto.getRandomValues(new Uint8Array(32))),
  ): string {
    const fields = {
      version: 1,
      from: this.client.identityHex,
      to,
      nonce,
      issuedAt: Date.now(),
      content,
    };
    const frame = signIdentityAuthJson(this.client.identitySigner(), "group.frame", this.client.identityId, fields);
    return JSON.stringify(frameSchema.parse(frame));
  }

  private send(to: string, frame: string): void {
    if (!this.client.online) throw new Error("Private groups require an online relay connection");
    this.client.sendWs({ type: "group_frame", to, frame });
  }

  async request(
    to: string,
    request: GroupRequest,
    nonce = toHex(crypto.getRandomValues(new Uint8Array(32))),
  ): Promise<GroupReply> {
    id.parse(to);
    id.parse(nonce);
    groupRequestSchema.parse(request);
    if (this.pending.size >= 32) throw new Error("Too many pending private group operations");
    const pendingId = `${to}:${nonce}`;
    if (this.pending.has(pendingId)) throw new Error("Private group operation is already in flight");
    const send = () => this.send(to, this.frame(to, { kind: "request", request }, nonce));
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retry: ReturnType<typeof setInterval> | undefined;
    try {
      const reply = await new Promise<GroupReply>((resolve, reject) => {
        this.pending.set(pendingId, { peer: to, resolve, reject });
        timer = setTimeout(() => reject(new Error("Private group peer did not acknowledge delivery")), 10_000);
        send();
        retry = setInterval(() => {
          try {
            send();
          } catch {
            reject(new Error("Private group relay disconnected"));
          }
        }, 1_000);
      });
      if (reply.kind === "rejected") throw new Error(reply.message);
      return reply;
    } finally {
      clearTimeout(timer);
      clearInterval(retry);
      this.pending.delete(pendingId);
    }
  }

  private async handle(message: unknown): Promise<void> {
    const envelope = z.object({ type: z.literal("group_frame"), frame: z.string().max(262_144) }).parse(message);
    const frame = frameSchema.parse(JSON.parse(envelope.frame));
    if (frame.to !== this.client.identityHex || Math.abs(frame.issuedAt - Date.now()) > 300_000) return;
    const verify = this.client.identityChain
      ? this.client.identityChain.verifyIdentityAuthJson.bind(this.client.identityChain)
      : verifyIdentityAuthJson;
    if (!(await verify(frame, "group.frame", frame.from))) return;
    if (frame.content.kind === "reply") {
      const pending = this.pending.get(`${frame.from}:${frame.content.requestId}`);
      if (pending?.peer === frame.from) pending.resolve(frame.content.reply);
      return;
    }
    const request = frame.content.request;
    const receiving = this.receiving.then(async () => {
      let reply: GroupReply;
      try {
        reply = await this.receive(frame.from, request, frame.nonce);
      } catch {
        reply = { kind: "rejected", message: "Private group operation was rejected" };
      }
      const encoded = this.frame(frame.from, { kind: "reply", requestId: frame.nonce, reply });
      this.send(frame.from, encoded);
    });
    this.receiving = receiving.catch(() => {});
    await receiving;
  }
}
