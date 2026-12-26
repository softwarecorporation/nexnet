import { z } from "zod";
import { signIdentityAuthJson } from "@nexnet/protocol";
import { hex32 } from "@nexnet/chain/protocol";
import type { NexnetClient } from "./client.js";

const label = z.string().trim().min(1).max(32);
const labels = z.array(label).max(16);
const profileInput = z
  .object({ username: label.optional(), bio: z.string().max(8192).optional(), interests: labels, languages: labels })
  .strict();
const publicFields = {
  identityId: hex32,
  username: z.string().max(32).nullable(),
  bio: z.string().max(8192).optional(),
  interests: labels,
  languages: labels,
  reputationEvidence: z.literal("insufficient"),
};
const profileSchema = z.object({ ...publicFields, online: z.boolean().nullable() }).strict();
const matchSchema = z.object(publicFields).strict();
const groupSchema = z
  .object({
    groupId: hex32,
    name: z.string().trim().min(1).max(120),
    creator: hex32,
    discoverable: z.literal(true),
    createdAt: z.number().int().nonnegative(),
  })
  .strict();
const listingInput = z
  .object({ groupId: hex32, name: z.string().trim().min(1).max(120), discoverable: z.boolean() })
  .strict();
const matchInput = z
  .object({ interests: labels, languages: labels, exclude: z.array(hex32).max(256).optional() })
  .strict();

export type DiscoveryProfile = z.infer<typeof profileSchema>;
export type DiscoveryMatch = z.infer<typeof matchSchema>;
export type DiscoveryGroup = z.infer<typeof groupSchema>;
type DiscoveryFetch = (url: string, options: RequestInit) => Promise<Response>;

export class DiscoveryRequestError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterMs?: number,
  ) {
    super(`Discovery request failed (${status})`);
  }
}

// One ordered request stream per device, even when an app creates multiple discovery views.
const writes = new WeakMap<NexnetClient, { issuedAt: number; tail: Promise<unknown> }>();

/** Opt-in public discovery. Private messages and contact graphs are never published here. */
export class DiscoveryClient {
  readonly url: string;
  constructor(
    private readonly client: NexnetClient,
    options: { url: string; fetch?: DiscoveryFetch },
  ) {
    const url = new URL(options.url);
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/" ||
      (url.protocol !== "https:" &&
        !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
    )
      throw new Error("Use a bare HTTPS discovery origin (HTTP is permitted only for local development)");
    if (client.network.mode === "private" && options.fetch && options.fetch !== client.network.fetch)
      throw new Error("Private discovery must use the client's network adapter");
    this.url = url.origin;
    this.fetch = options.fetch ?? client.network.fetch;
  }
  private readonly fetch: DiscoveryFetch;

  private async request(path: string, method = "GET", body?: unknown): Promise<{ status: number; value: unknown }> {
    const response = await this.fetch(`${this.url}/discovery${path}`, {
      method,
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.body) throw new Error("Empty discovery response");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.length;
        if (size > 1_000_000) throw new Error("Discovery response exceeds limit");
        chunks.push(part.value);
      }
    } finally {
      await reader.cancel();
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!response.ok && response.status !== 404) {
      const error = z.object({ retryAfterMs: z.number().nonnegative().optional() }).passthrough().safeParse(value);
      throw new DiscoveryRequestError(response.status, error.success ? error.data.retryAfterMs : undefined);
    }
    return { status: response.status, value };
  }

  private write(path: string, operation: string, fields: Record<string, unknown>, method = "POST"): Promise<unknown> {
    let state = writes.get(this.client);
    if (!state) {
      state = { issuedAt: 0, tail: Promise.resolve() };
      writes.set(this.client, state);
    }
    const stream = state;
    const result = stream.tail.then(async () => {
      await this.client.ensureDeviceCertificate();
      const now = Date.now();
      stream.issuedAt = Math.max(now, stream.issuedAt + 1);
      const body = signIdentityAuthJson(this.client.identitySigner(), operation, this.client.identityId, {
        ...fields,
        identityId: this.client.identityHex,
        issuedAt: stream.issuedAt,
      });
      const response = await this.request(path, method, body);
      if (response.status === 404) throw new DiscoveryRequestError(404);
      return response.value;
    });
    stream.tail = result.catch(() => undefined);
    return result;
  }

  private async verifiedNames<T extends DiscoveryMatch>(profiles: T[]): Promise<T[]> {
    const chain = this.client.identityChain;
    if (!chain) return profiles;
    await chain.sync();
    return profiles.map((profile) => ({ ...profile, username: chain.identity(profile.identityId)?.username ?? null }));
  }

  async publishProfile(input: z.input<typeof profileInput>): Promise<DiscoveryProfile> {
    const fields = profileInput.parse(input);
    if (!this.client.identityChain && !fields.username)
      throw new Error("A username is required in development identity mode");
    const response = z
      .object({ ok: z.literal(true), profile: profileSchema })
      .strict()
      .parse(await this.write("/profile", "discovery.profile.upsert", fields));
    if (response.profile.identityId !== this.client.identityHex)
      throw new Error("Discovery returned another identity's profile");
    const [profile] = await this.verifiedNames([response.profile]);
    return profile!;
  }

  async profile(identity: string): Promise<DiscoveryProfile | null> {
    const response = await this.request(`/profile/${hex32.parse(identity)}`);
    if (response.status === 404) return null;
    const profile = profileSchema.parse(response.value);
    if (profile.identityId !== identity) throw new Error("Discovery returned another identity's profile");
    return (await this.verifiedNames([profile]))[0]!;
  }

  async removeProfile(): Promise<boolean> {
    return z
      .object({ ok: z.literal(true), removed: z.boolean() })
      .strict()
      .parse(await this.write(`/profile/${this.client.identityHex}`, "discovery.profile.delete", {}, "DELETE")).removed;
  }

  async searchByInterest(tag: string): Promise<DiscoveryProfile[]> {
    const value = await this.request("/search/interest", "POST", { tag: label.parse(tag) });
    const result = z
      .object({ tag: z.string(), count: z.number().int().nonnegative(), profiles: z.array(profileSchema).max(2048) })
      .strict()
      .parse(value.value);
    return this.verifiedNames(result.profiles);
  }

  async searchByLanguage(language: string): Promise<DiscoveryProfile[]> {
    const value = await this.request("/search/language", "POST", { language: label.parse(language) });
    const result = z
      .object({
        language: z.string(),
        count: z.number().int().nonnegative(),
        profiles: z.array(profileSchema).max(2048),
      })
      .strict()
      .parse(value.value);
    return this.verifiedNames(result.profiles);
  }

  async randomMatch(input: z.input<typeof matchInput>): Promise<DiscoveryMatch | null> {
    const fields = matchInput.parse(input);
    const response = z
      .union([
        z.object({ match: z.null(), reason: z.string() }).strict(),
        z.object({ match: matchSchema, candidatesConsidered: z.number().int().positive() }).strict(),
      ])
      .parse(await this.write("/random-match", "discovery.random-match", fields));
    if (!response.match) return null;
    if (response.match.identityId === this.client.identityHex || fields.exclude?.includes(response.match.identityId))
      throw new Error("Discovery returned an excluded identity");
    return (await this.verifiedNames([response.match]))[0]!;
  }

  async block(identity: string): Promise<void> {
    if (identity === this.client.identityHex) throw new Error("Cannot block your own identity");
    z.object({ ok: z.literal(true) })
      .strict()
      .parse(await this.write("/block", "discovery.block", { blockedIdentityId: hex32.parse(identity) }));
  }

  async publishGroup(input: z.input<typeof listingInput>): Promise<void> {
    const fields = listingInput.parse(input);
    const chain = this.client.identityChain;
    if (!chain) throw new Error("Group discovery requires a pinned chain");
    await chain.sync();
    if (chain.groupCreator(fields.groupId) !== this.client.identityHex)
      throw new Error("Only the chain-recorded creator can publish this group");
    z.object({ ok: z.literal(true) })
      .strict()
      .parse(await this.write("/groups", "discovery.group.publish", fields));
  }

  async groups(): Promise<DiscoveryGroup[]> {
    const chain = this.client.identityChain;
    if (!chain) throw new Error("Group discovery requires a pinned chain");
    const response = await this.request("/groups");
    const result = z
      .object({ count: z.number().int().nonnegative(), groups: z.array(groupSchema).max(2048) })
      .strict()
      .parse(response.value);
    await chain.sync();
    return result.groups.filter((group) => chain.groupCreator(group.groupId) === group.creator);
  }
}
