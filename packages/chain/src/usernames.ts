import { z } from "zod";
import { digest, hex32, username } from "./protocol.js";

const count = z.number().int().min(1).max(0xffffffff);
const entrySchema = z.object({ name: username, identity: hex32 }).strict();
const membershipSchema = z
  .object({
    entry: entrySchema,
    index: z.number().int().nonnegative().max(0xfffffffe),
    size: count,
    siblings: z.array(hex32).max(32),
  })
  .strict();
export const usernameProofSchema = z
  .object({
    dataRoot: hex32,
    tree: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("present"), member: membershipSchema }).strict(),
      z
        .object({ kind: z.literal("absent"), left: membershipSchema.nullable(), right: membershipSchema.nullable() })
        .strict(),
    ]),
  })
  .strict();
export type UsernameProof = z.infer<typeof usernameProofSchema>;
type Membership = z.infer<typeof membershipSchema>;

const leaf = (entry: z.infer<typeof entrySchema>) => digest("nexnet username leaf v1", entry);
const branch = (left: string, right: string) => digest("nexnet username branch v1", { left, right });
const treeRoot = (size: number, hash: string) => digest("nexnet username tree v1", { size, hash });
const emptyTree = treeRoot(0, digest("nexnet username empty v1", null));
export const stateCommitment = (dataRoot: string, namesRoot: string) =>
  digest("nexnet chain state v2", { dataRoot, namesRoot });
export const emptyStateRoot = stateCommitment(
  digest("nexnet chain state data v2", {
    accounts: [],
    nonces: [],
    posts: [],
    groups: [],
    relays: [],
  }),
  emptyTree,
);

/** Sorted, count-bound Merkle tree. A missing name is bounded by adjacent leaves. */
export class UsernameTree {
  private readonly entries: z.infer<typeof entrySchema>[];
  private readonly layers: string[][];
  readonly root: string;
  constructor(names: ReadonlyMap<string, string>) {
    this.entries = [...names]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, identity]) => entrySchema.parse({ name, identity }));
    this.layers = [this.entries.map(leaf)];
    while (this.layers.at(-1)!.length > 1) {
      const previous = this.layers.at(-1)!;
      const next: string[] = [];
      for (let i = 0; i < previous.length; i += 2) next.push(branch(previous[i]!, previous[i + 1] ?? previous[i]!));
      this.layers.push(next);
    }
    this.root = this.entries.length ? treeRoot(this.entries.length, this.layers.at(-1)![0]!) : emptyTree;
  }
  private member(index: number): Membership {
    const entry = this.entries[index];
    if (!entry) throw new Error("Username leaf index is outside the tree");
    const siblings: string[] = [];
    let position = index;
    for (const layer of this.layers.slice(0, -1)) {
      siblings.push(layer[position % 2 ? position - 1 : position + 1] ?? layer[position]!);
      position = Math.floor(position / 2);
    }
    return { entry, index, size: this.entries.length, siblings };
  }
  proof(name: string): UsernameProof["tree"] {
    username.parse(name);
    let lower = 0;
    let upper = this.entries.length;
    while (lower < upper) {
      const middle = Math.floor((lower + upper) / 2);
      if (this.entries[middle]!.name < name) lower = middle + 1;
      else upper = middle;
    }
    if (this.entries[lower]?.name === name) return { kind: "present", member: this.member(lower) };
    return {
      kind: "absent",
      left: lower ? this.member(lower - 1) : null,
      right: lower < this.entries.length ? this.member(lower) : null,
    };
  }
}

function membershipRoot(member: Membership): string {
  let position = member.index;
  let width = member.size;
  let hash = leaf(member.entry);
  if (position >= width) throw new Error("Username proof index exceeds its tree size");
  let depth = 0;
  while (width > 1) {
    const sibling = member.siblings[depth++];
    if (!sibling) throw new Error("Username proof omits a Merkle sibling");
    if (position % 2 === 0 && position + 1 === width && sibling !== hash)
      throw new Error("Username proof has an invalid duplicate leaf");
    hash = position % 2 ? branch(sibling, hash) : branch(hash, sibling);
    position = Math.floor(position / 2);
    width = Math.ceil(width / 2);
  }
  if (depth !== member.siblings.length) throw new Error("Username proof has extra Merkle siblings");
  return treeRoot(member.size, hash);
}

/** Verify against a separately authenticated finalized state root. Invalid proofs throw. */
export function verifyUsernameProof(stateRoot: string, name: string, input: unknown): string | null {
  username.parse(name);
  const { dataRoot, tree } = usernameProofSchema.parse(input);
  let namesRoot: string;
  let identity: string | null = null;
  if (tree.kind === "present") {
    if (tree.member.entry.name !== name) throw new Error("Username proof answers another name");
    namesRoot = membershipRoot(tree.member);
    identity = tree.member.entry.identity;
  } else {
    const { left, right } = tree;
    if ((left && left.entry.name >= name) || (right && right.entry.name <= name))
      throw new Error("Username absence proof does not bound the requested name");
    if (left && right) {
      namesRoot = membershipRoot(left);
      if (left.size !== right.size || left.index + 1 !== right.index || membershipRoot(right) !== namesRoot)
        throw new Error("Username absence proof leaves are not adjacent in one tree");
    } else if (left) {
      if (left.index + 1 !== left.size) throw new Error("Username absence proof omits a right neighbor");
      namesRoot = membershipRoot(left);
    } else if (right) {
      if (right.index !== 0) throw new Error("Username absence proof omits a left neighbor");
      namesRoot = membershipRoot(right);
    } else namesRoot = emptyTree;
  }
  if (stateCommitment(dataRoot, namesRoot) !== stateRoot)
    throw new Error("Username proof differs from finalized state");
  return identity;
}
