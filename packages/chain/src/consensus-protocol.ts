import { z } from "zod";
import { publicKeyFromSecret, sign, verify } from "@nexnet/crypto";
import { fromHex, toHex } from "@nexnet/protocol";
import { digest, hex32, transactionSchema } from "./protocol.js";

const counter = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER - 1);
const signature = z.string().regex(/^[0-9a-f]{128}$/);
export const committeeGenesisSchema = z
  .object({
    version: z.literal(2),
    network: z.string().min(1).max(80),
    application: hex32,
    initialStateRoot: hex32,
    owner: hex32.nullable(),
    epoch: counter,
    validators: z
      .array(z.object({ publicKey: hex32, power: counter.min(1) }).strict())
      .min(4)
      .max(21)
      .refine(
        (validators) => new Set(validators.map((v) => v.publicKey)).size === validators.length,
        "Duplicate validator",
      ),
  })
  .strict();
export type CommitteeGenesis = z.infer<typeof committeeGenesisSchema>;
export const voteSchema = z
  .object({
    chainId: hex32,
    epoch: counter,
    view: counter.min(1),
    blockId: hex32,
    validator: hex32,
    signature,
  })
  .strict();
export type Vote = z.infer<typeof voteSchema>;
export const quorumSchema = z
  .object({
    chainId: hex32,
    epoch: counter,
    view: counter,
    blockId: hex32,
    votes: z.array(z.object({ validator: hex32, signature }).strict()).max(21),
  })
  .strict();
export type QuorumCertificate = z.infer<typeof quorumSchema>;
export const timeoutSchema = z
  .object({
    chainId: hex32,
    epoch: counter,
    view: counter.min(1),
    highQC: quorumSchema,
    validator: hex32,
    signature,
  })
  .strict();
export type Timeout = z.infer<typeof timeoutSchema>;
export const timeoutCertificateSchema = z
  .object({
    view: counter.min(1),
    timeouts: z.array(timeoutSchema).min(1).max(21),
  })
  .strict();
export type TimeoutCertificate = z.infer<typeof timeoutCertificateSchema>;
export const proposalSchema = z
  .object({
    version: z.literal(2),
    chainId: hex32,
    epoch: counter,
    view: counter.min(1),
    height: counter.min(1),
    parent: hex32,
    justify: quorumSchema,
    timeout: timeoutCertificateSchema.nullable(),
    proposer: hex32,
    timestamp: counter,
    transactions: z.array(transactionSchema).max(16),
    stateRoot: hex32,
    id: hex32,
    signature,
  })
  .strict();
export type Proposal = z.infer<typeof proposalSchema>;
export type ProposalBody = Omit<Proposal, "id" | "signature">;
export const finalitySchema = z
  .object({
    blocks: z.tuple([proposalSchema, proposalSchema, proposalSchema]),
    qc: quorumSchema,
  })
  .strict();
export type FinalityProof = z.infer<typeof finalitySchema>;

export const committeeChainId = (genesis: CommitteeGenesis) => digest("nexnet hotstuff genesis v1", genesis);
export const proposalId = (body: ProposalBody) => digest("nexnet hotstuff proposal v1", body);
const signedId = (domain: string, value: unknown, secret: Uint8Array) =>
  toHex(sign(secret, fromHex(digest(domain, value))));

export function signVote(body: Omit<Vote, "signature" | "validator">, secret: Uint8Array): Vote {
  const fields = { ...body, validator: toHex(publicKeyFromSecret(secret)) };
  return { ...fields, signature: signedId("nexnet hotstuff vote v1", fields, secret) };
}
export function signTimeout(body: Omit<Timeout, "signature" | "validator">, secret: Uint8Array): Timeout {
  const fields = { ...body, validator: toHex(publicKeyFromSecret(secret)) };
  return { ...fields, signature: signedId("nexnet hotstuff timeout v1", fields, secret) };
}
export function signProposal(body: ProposalBody, secret: Uint8Array): Proposal {
  const id = proposalId(body);
  return { ...body, id, signature: toHex(sign(secret, fromHex(id))) };
}

/** Signature and quorum checks shared by validators and future light clients. */
export class Committee {
  readonly genesis: CommitteeGenesis;
  readonly id: string;
  readonly initialQC: QuorumCertificate;
  private readonly power: Map<string, bigint>;
  private readonly total: bigint;
  constructor(genesis: CommitteeGenesis) {
    this.genesis = committeeGenesisSchema.parse(genesis);
    this.id = committeeChainId(this.genesis);
    this.power = new Map(this.genesis.validators.map((v) => [v.publicKey, BigInt(v.power)]));
    this.total = [...this.power.values()].reduce((a, b) => a + b, 0n);
    this.initialQC = { chainId: this.id, epoch: genesis.epoch, view: 0, blockId: this.id, votes: [] };
  }
  has(validator: string): boolean {
    return this.power.has(validator);
  }
  leader(view: number): string {
    return this.genesis.validators[view % this.genesis.validators.length]!.publicKey;
  }
  quorum(validators: Iterable<string>): boolean {
    const seen = new Set<string>();
    let power = 0n;
    for (const validator of validators) {
      const value = this.power.get(validator);
      if (value === undefined || seen.has(validator)) return false;
      seen.add(validator);
      power += value;
    }
    return 3n * power > 2n * this.total;
  }
  verifyVote(input: unknown): input is Vote {
    const parsed = voteSchema.safeParse(input);
    if (!parsed.success) return false;
    const { signature, ...vote } = parsed.data;
    return (
      vote.chainId === this.id &&
      vote.epoch === this.genesis.epoch &&
      this.has(vote.validator) &&
      verify(fromHex(vote.validator), fromHex(digest("nexnet hotstuff vote v1", vote)), fromHex(signature))
    );
  }
  verifyQC(input: unknown): input is QuorumCertificate {
    const parsed = quorumSchema.safeParse(input);
    if (!parsed.success) return false;
    const qc = parsed.data;
    if (qc.chainId !== this.id || qc.epoch !== this.genesis.epoch) return false;
    if (qc.view === 0) return qc.blockId === this.id && qc.votes.length === 0;
    return (
      this.quorum(qc.votes.map((v) => v.validator)) &&
      qc.votes.every((vote) =>
        this.verifyVote({
          chainId: qc.chainId,
          epoch: qc.epoch,
          view: qc.view,
          blockId: qc.blockId,
          ...vote,
        }),
      )
    );
  }
  verifyTimeout(input: unknown): input is Timeout {
    const parsed = timeoutSchema.safeParse(input);
    if (!parsed.success) return false;
    const { signature, ...timeout } = parsed.data;
    return (
      timeout.chainId === this.id &&
      timeout.epoch === this.genesis.epoch &&
      this.has(timeout.validator) &&
      timeout.highQC.view < timeout.view &&
      this.verifyQC(timeout.highQC) &&
      verify(fromHex(timeout.validator), fromHex(digest("nexnet hotstuff timeout v1", timeout)), fromHex(signature))
    );
  }
  verifyTC(input: unknown): input is TimeoutCertificate {
    const parsed = timeoutCertificateSchema.safeParse(input);
    if (!parsed.success) return false;
    const tc = parsed.data;
    return (
      this.quorum(tc.timeouts.map((t) => t.validator)) &&
      tc.timeouts.every((t) => t.view === tc.view && this.verifyTimeout(t))
    );
  }
  verifyProposal(input: unknown): input is Proposal {
    const parsed = proposalSchema.safeParse(input);
    if (!parsed.success) return false;
    const { id, signature, ...body } = parsed.data;
    if (
      body.chainId !== this.id ||
      body.epoch !== this.genesis.epoch ||
      body.proposer !== this.leader(body.view) ||
      body.parent !== body.justify.blockId ||
      body.justify.view >= body.view ||
      !this.verifyQC(body.justify) ||
      proposalId(body) !== id ||
      !verify(fromHex(body.proposer), fromHex(id), fromHex(signature))
    )
      return false;
    if (body.view === body.justify.view + 1) return body.timeout === null;
    return (
      body.timeout !== null &&
      body.timeout.view + 1 === body.view &&
      this.verifyTC(body.timeout) &&
      body.timeout.timeouts.every((t) => t.highQC.view <= body.justify.view)
    );
  }
  verifyFinality(input: unknown): input is FinalityProof {
    const parsed = finalitySchema.safeParse(input);
    if (!parsed.success) return false;
    const {
      blocks: [first, second, third],
      qc,
    } = parsed.data;
    return (
      [first, second, third].every((block) => this.verifyProposal(block)) &&
      this.verifyQC(qc) &&
      second.parent === first.id &&
      third.parent === second.id &&
      second.view === first.view + 1 &&
      third.view === second.view + 1 &&
      second.height === first.height + 1 &&
      third.height === second.height + 1 &&
      second.timestamp >= first.timestamp &&
      third.timestamp >= second.timestamp &&
      second.justify.view === first.view &&
      third.justify.view === second.view &&
      qc.blockId === third.id &&
      qc.view === third.view
    );
  }
}
