import { z } from "zod";
import { publicKeyFromSecret } from "@nexnet/crypto";
import { toHex } from "@nexnet/protocol";
import { hex32, transactionSchema, type Transaction } from "./protocol.js";
import {
  Committee,
  proposalSchema,
  quorumSchema,
  voteSchema,
  timeoutSchema,
  timeoutCertificateSchema,
  signProposal,
  signVote,
  signTimeout,
  type CommitteeGenesis,
  type Proposal,
  type QuorumCertificate,
  type Vote,
  type Timeout,
  type TimeoutCertificate,
  type FinalityProof,
} from "./consensus-protocol.js";

export * from "./consensus-protocol.js";

const snapshotSchema = z
  .object({
    chainId: hex32,
    validator: hex32,
    view: z
      .number()
      .int()
      .min(1)
      .max(Number.MAX_SAFE_INTEGER - 1),
    highQC: quorumSchema,
    lockedQC: quorumSchema,
    committed: hex32,
    blocks: z.array(proposalSchema),
    lastVote: voteSchema.nullable(),
    lastTimeout: timeoutSchema.nullable(),
    lastProposal: hex32.nullable(),
    timeoutCertificate: timeoutCertificateSchema.nullable(),
  })
  .strict();
export type ConsensusSnapshot = z.infer<typeof snapshotSchema>;

export interface ConsensusStore {
  load(): unknown;
  /** Must durably replace the whole snapshot before returning. One writer per validator. */
  save(snapshot: ConsensusSnapshot): void;
}
export interface ExecutionInput {
  parent: Proposal | null;
  transactions: Transaction[];
  height: number;
  timestamp: number;
}
export interface ConsensusConfig {
  genesis: CommitteeGenesis;
  secretKey: Uint8Array;
  store: ConsensusStore;
  /** Pure fork-local execution. Return the computed state root; never commit application state here. */
  execute(input: ExecutionInput): Promise<string>;
  now?: () => number;
}

/** Fixed-epoch chained HotStuff core. Transport and epoch transitions are outside this state machine. */
export class HotStuff {
  readonly committee: Committee;
  readonly validator: string;
  private blocks = new Map<string, Proposal>();
  // Validly signed proposals that can never extend our committed history. Retained only
  // to recognize descendants during peer catch-up; never voted on or exposed as blocks.
  private obsolete = new Map<string, { height: number; timestamp: number }>();
  private votes = new Map<string, Map<string, Vote>>();
  private timeouts = new Map<number, Map<string, Timeout>>();
  private state: ConsensusSnapshot;
  private tail: Promise<unknown> = Promise.resolve();
  private failed = false;

  private constructor(private readonly config: ConsensusConfig) {
    this.committee = new Committee(config.genesis);
    this.validator = toHex(publicKeyFromSecret(config.secretKey));
    if (!this.committee.has(this.validator)) throw new Error("Signing key is not in the pinned validator committee");
    this.state = {
      chainId: this.committee.id,
      validator: this.validator,
      view: 1,
      highQC: this.committee.initialQC,
      lockedQC: this.committee.initialQC,
      committed: this.committee.id,
      blocks: [],
      lastVote: null,
      lastTimeout: null,
      lastProposal: null,
      timeoutCertificate: null,
    };
  }

  static async open(config: ConsensusConfig): Promise<HotStuff> {
    const node = new HotStuff(config);
    const stored = config.store.load();
    if (stored === null || stored === undefined) {
      node.persist();
      return node;
    }
    const snapshot = snapshotSchema.parse(stored);
    if (snapshot.chainId !== node.committee.id || snapshot.validator !== node.validator)
      throw new Error("Consensus snapshot belongs to another chain or validator");
    for (const block of snapshot.blocks) {
      if (node.blocks.has(block.id)) throw new Error("Duplicate stored proposal");
      await node.validateProposal(block);
      node.blocks.set(block.id, block);
    }
    node.knownQC(snapshot.highQC);
    node.knownQC(snapshot.lockedQC);
    if (
      snapshot.lockedQC.view > snapshot.highQC.view ||
      snapshot.highQC.view >= snapshot.view ||
      (snapshot.committed !== node.committee.id && !node.blocks.has(snapshot.committed))
    )
      throw new Error("Invalid stored lock, view or committed block");
    if (
      snapshot.lastVote &&
      (!node.committee.verifyVote(snapshot.lastVote) ||
        snapshot.lastVote.validator !== node.validator ||
        snapshot.lastVote.view > snapshot.view ||
        node.blocks.get(snapshot.lastVote.blockId)?.view !== snapshot.lastVote.view)
    )
      throw new Error("Invalid stored vote");
    if (
      snapshot.lastTimeout &&
      (!node.committee.verifyTimeout(snapshot.lastTimeout) ||
        snapshot.lastTimeout.validator !== node.validator ||
        snapshot.lastTimeout.view > snapshot.view)
    )
      throw new Error("Invalid stored timeout");
    if (
      snapshot.timeoutCertificate &&
      (!node.committee.verifyTC(snapshot.timeoutCertificate) || snapshot.timeoutCertificate.view >= snapshot.view)
    )
      throw new Error("Invalid stored timeout certificate");
    if (snapshot.lastTimeout) node.knownQC(snapshot.lastTimeout.highQC);
    if (snapshot.timeoutCertificate)
      for (const timeout of snapshot.timeoutCertificate.timeouts) node.knownQC(timeout.highQC);
    if (
      snapshot.lastProposal &&
      (node.blocks.get(snapshot.lastProposal)?.proposer !== node.validator ||
        node.blocks.get(snapshot.lastProposal)!.view > snapshot.view)
    )
      throw new Error("Invalid stored proposal");
    node.state = snapshot;
    if (
      !node.extends(snapshot.highQC.blockId, snapshot.committed) ||
      !node.extends(snapshot.lockedQC.blockId, snapshot.committed)
    )
      throw new Error("Stored authority conflicts with committed history");
    return node;
  }

  private serialize<T>(operation: () => T | Promise<T>): Promise<T> {
    const result = this.tail.then(() => {
      if (this.failed) throw new Error("Consensus storage failed; reopen before signing again");
      return operation();
    });
    this.tail = result.catch(() => undefined);
    return result;
  }
  private persist(): void {
    this.state.blocks = [...this.blocks.values()];
    try {
      this.config.store.save(structuredClone(this.state));
    } catch (error) {
      this.failed = true;
      throw error;
    }
  }
  private knownQC(qc: QuorumCertificate): void {
    if (!this.committee.verifyQC(qc)) throw new Error("Invalid quorum certificate");
    if (qc.view !== 0 && this.blocks.get(qc.blockId)?.view !== qc.view)
      throw new Error(`Missing certified proposal: ${qc.blockId}`);
  }
  private extends(blockId: string, ancestor: string): boolean {
    for (let id: string | undefined = blockId; id; id = this.blocks.get(id)?.parent) {
      if (id === ancestor) return true;
      if (id === this.committee.id) return false;
    }
    return false;
  }
  private async validateProposal(block: Proposal): Promise<void> {
    if (!this.committee.verifyProposal(block)) throw new Error("Invalid signed proposal or view justification");
    this.knownQC(block.justify);
    if (block.timeout) for (const timeout of block.timeout.timeouts) this.knownQC(timeout.highQC);
    const parent = this.blocks.get(block.parent) ?? null;
    if (
      block.height !== (parent?.height ?? 0) + 1 ||
      block.timestamp < (parent?.timestamp ?? 0) ||
      block.timestamp > (this.config.now ?? Date.now)() + 300_000 ||
      !this.extends(block.parent, this.state.committed) ||
      new TextEncoder().encode(JSON.stringify(block)).length > 262_144
    )
      throw new Error("Invalid proposal height, timestamp, committed ancestry or size");
    const stateRoot = await this.config.execute({
      parent: structuredClone(parent),
      transactions: structuredClone(block.transactions),
      height: block.height,
      timestamp: block.timestamp,
    });
    if (stateRoot !== block.stateRoot) throw new Error("Proposal state root differs from local execution");
  }
  /** A validly signed proposal from a branch that can no longer reach our committed head. */
  private isObsoleteBlock(block: Proposal): boolean {
    if (!this.committee.verifyProposal(block)) return false;
    const parent = block.parent === this.committee.id ? { height: 0, timestamp: 0 } : this.blocks.get(block.parent);
    const staleParent = this.obsolete.get(block.parent);
    if (!parent && !staleParent) return false;
    const parentHeight = parent?.height ?? staleParent!.height;
    const parentTimestamp = parent?.timestamp ?? staleParent!.timestamp;
    if (
      block.height !== parentHeight + 1 ||
      block.timestamp < parentTimestamp ||
      block.timestamp > (this.config.now ?? Date.now)() + 300_000 ||
      new TextEncoder().encode(JSON.stringify(block)).length > 262_144
    )
      return false;
    if (staleParent) return true;
    return !this.extends(block.parent, this.state.committed);
  }
  private observeQC(qc: QuorumCertificate): void {
    this.knownQC(qc);
    const tip = this.blocks.get(qc.blockId);
    const parent = tip ? this.blocks.get(tip.parent) : undefined;
    const grandparent = parent ? this.blocks.get(parent.parent) : undefined;
    if (
      tip &&
      parent &&
      grandparent &&
      tip.view === parent.view + 1 &&
      parent.view === grandparent.view + 1 &&
      grandparent.height > (this.blocks.get(this.state.committed)?.height ?? 0)
    ) {
      if (!this.extends(grandparent.id, this.state.committed)) throw new Error("Conflicting certified commit");
      this.state.committed = grandparent.id;
    }
    if (qc.view > this.state.highQC.view) this.state.highQC = qc;
    this.state.view = Math.max(this.state.view, qc.view + 1);
    if (tip && parent && tip.justify.view > this.state.lockedQC.view) this.state.lockedQC = tip.justify;
  }

  get view(): number {
    return this.state.view;
  }
  get leader(): string {
    return this.committee.leader(this.state.view);
  }
  checkpoint(): ConsensusSnapshot {
    return structuredClone(this.state);
  }
  proposal(id: string): Proposal | null {
    return structuredClone(this.blocks.get(id) ?? null);
  }
  /** True for a validly signed proposal ignored because it cannot extend committed ancestry. */
  isObsoleteProposal(id: string): boolean {
    return this.obsolete.has(id);
  }
  committedBlocks(): Proposal[] {
    const committed: Proposal[] = [];
    for (let block = this.blocks.get(this.state.committed); block; block = this.blocks.get(block.parent))
      committed.push(structuredClone(block));
    return committed.reverse();
  }
  finality(): FinalityProof | null {
    if (this.state.committed === this.committee.id) return null;
    for (const qc of [this.state.highQC, ...[...this.blocks.values()].map((block) => block.justify)]) {
      const third = this.blocks.get(qc.blockId);
      const second = third ? this.blocks.get(third.parent) : undefined;
      const first = second ? this.blocks.get(second.parent) : undefined;
      if (first?.id === this.state.committed && second && third) {
        const proof: FinalityProof = { blocks: [first, second, third], qc };
        if (this.committee.verifyFinality(proof)) return structuredClone(proof);
      }
    }
    throw new Error("Committed block has no stored three-chain proof");
  }

  propose(input: Transaction[]): Promise<Proposal> {
    return this.serialize(async () => {
      if (this.validator !== this.leader) throw new Error("Only the current leader can propose");
      if (this.state.lastTimeout?.view === this.view) throw new Error("This validator already timed out the view");
      const transactions = z.array(transactionSchema).max(16).parse(input);
      const previous = this.state.lastProposal ? this.blocks.get(this.state.lastProposal) : null;
      if (previous?.view === this.view) {
        if (JSON.stringify(previous.transactions) !== JSON.stringify(transactions))
          throw new Error("Already proposed in this view");
        return structuredClone(previous);
      }
      const justify = this.state.highQC;
      const timeout = this.view === justify.view + 1 ? null : this.state.timeoutCertificate;
      if (this.view !== justify.view + 1 && timeout?.view !== this.view - 1)
        throw new Error("A timeout quorum is required to skip a view");
      const parent = this.blocks.get(justify.blockId) ?? null;
      const height = (parent?.height ?? 0) + 1;
      const timestamp = Math.max((this.config.now ?? Date.now)(), parent?.timestamp ?? 0);
      const stateRoot = hex32.parse(
        await this.config.execute({
          parent: structuredClone(parent),
          transactions: structuredClone(transactions),
          height,
          timestamp,
        }),
      );
      const block = proposalSchema.parse(
        signProposal(
          {
            version: 2,
            chainId: this.committee.id,
            epoch: this.committee.genesis.epoch,
            view: this.view,
            height,
            parent: justify.blockId,
            justify,
            timeout,
            proposer: this.validator,
            timestamp,
            transactions,
            stateRoot,
          },
          this.config.secretKey,
        ),
      );
      if (new TextEncoder().encode(JSON.stringify(block)).length > 262_144)
        throw new Error("Proposal exceeds block size limit");
      this.blocks.set(block.id, block);
      this.state.lastProposal = block.id;
      this.persist();
      return structuredClone(block);
    });
  }
  receiveProposal(input: unknown): Promise<Vote | null> {
    return this.serialize(async () => {
      const block = proposalSchema.parse(input);
      if (this.obsolete.has(block.id)) return null;
      if (!this.blocks.has(block.id)) {
        if (this.isObsoleteBlock(block)) {
          this.obsolete.set(block.id, { height: block.height, timestamp: block.timestamp });
          return null;
        }
        await this.validateProposal(block);
        this.blocks.set(block.id, block);
      } else if (!this.committee.verifyProposal(block)) throw new Error("Invalid signed proposal");
      this.observeQC(block.justify);
      if (block.timeout) {
        if (block.timeout.view + 1 > this.state.view) this.state.timeoutCertificate = block.timeout;
        this.state.view = Math.max(this.state.view, block.timeout.view + 1);
      }
      let vote: Vote | null = this.state.lastVote?.blockId === block.id ? this.state.lastVote : null;
      if (
        block.view === this.view &&
        (this.state.lastVote?.view ?? 0) < block.view &&
        (this.state.lastTimeout?.view ?? 0) < block.view &&
        (this.extends(block.parent, this.state.lockedQC.blockId) || block.justify.view > this.state.lockedQC.view)
      ) {
        vote = signVote(
          { chainId: this.committee.id, epoch: this.committee.genesis.epoch, view: block.view, blockId: block.id },
          this.config.secretKey,
        );
        this.state.lastVote = vote;
      }
      this.persist();
      return structuredClone(vote);
    });
  }
  receiveQC(input: unknown): Promise<void> {
    return this.serialize(() => {
      const qc = quorumSchema.parse(input);
      this.observeQC(qc);
      this.persist();
    });
  }
  receiveVote(input: unknown): Promise<QuorumCertificate | null> {
    return this.serialize(() => {
      const vote = voteSchema.parse(input);
      if (!this.committee.verifyVote(vote) || this.blocks.get(vote.blockId)?.view !== vote.view)
        throw new Error("Invalid vote or missing proposal");
      let votes = this.votes.get(vote.blockId);
      if (!votes) {
        votes = new Map();
        this.votes.set(vote.blockId, votes);
      }
      votes.set(vote.validator, vote);
      if (!this.committee.quorum(votes.keys())) return null;
      const qc: QuorumCertificate = {
        chainId: vote.chainId,
        epoch: vote.epoch,
        view: vote.view,
        blockId: vote.blockId,
        votes: [...votes.values()]
          .sort((a, b) => a.validator.localeCompare(b.validator))
          .map(({ validator, signature }) => ({ validator, signature })),
      };
      this.observeQC(qc);
      this.persist();
      return structuredClone(qc);
    });
  }
  timeout(): Promise<Timeout> {
    return this.serialize(() => {
      if (this.state.lastTimeout?.view === this.view) return structuredClone(this.state.lastTimeout);
      const timeout = signTimeout(
        { chainId: this.committee.id, epoch: this.committee.genesis.epoch, view: this.view, highQC: this.state.highQC },
        this.config.secretKey,
      );
      this.state.lastTimeout = timeout;
      this.persist();
      return structuredClone(timeout);
    });
  }
  receiveTimeout(input: unknown): Promise<TimeoutCertificate | null> {
    return this.serialize(() => {
      const timeout = timeoutSchema.parse(input);
      if (!this.committee.verifyTimeout(timeout)) throw new Error("Invalid signed timeout");
      this.observeQC(timeout.highQC);
      let timeouts = this.timeouts.get(timeout.view);
      if (!timeouts) {
        timeouts = new Map();
        this.timeouts.set(timeout.view, timeouts);
      }
      timeouts.set(timeout.validator, timeout);
      let certificate: TimeoutCertificate | null = null;
      if (this.committee.quorum(timeouts.keys())) {
        certificate = {
          view: timeout.view,
          timeouts: [...timeouts.values()].sort((a, b) => a.validator.localeCompare(b.validator)),
        };
        if (certificate.view + 1 > this.view) {
          this.state.timeoutCertificate = certificate;
          this.state.view = certificate.view + 1;
        }
      }
      this.persist();
      return structuredClone(certificate);
    });
  }
}
