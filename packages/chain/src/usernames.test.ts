import { expect, test } from "bun:test";
import { digest } from "./protocol.js";
import { ChainState } from "./state.js";
import { UsernameTree, emptyStateRoot, stateCommitment, verifyUsernameProof, type UsernameProof } from "./usernames.js";

test("username commitments match the count-bound sorted tree and authenticate absence at every boundary", () => {
  const entries = [
    { name: "amy", identity: "1".repeat(64) },
    { name: "max", identity: "2".repeat(64) },
    { name: "zoe", identity: "3".repeat(64) },
  ];
  const [a, b, c] = entries.map((entry) => digest("nexnet username leaf v1", entry));
  const left = digest("nexnet username branch v1", { left: a, right: b });
  const right = digest("nexnet username branch v1", { left: c, right: c });
  const expected = digest("nexnet username tree v1", {
    size: 3,
    hash: digest("nexnet username branch v1", { left, right }),
  });
  const tree = new UsernameTree(new Map(entries.toReversed().map((entry) => [entry.name, entry.identity])));
  expect(tree.root).toBe(expected);
  const dataRoot = "d".repeat(64);
  const root = stateCommitment(dataRoot, expected);
  for (const entry of entries)
    expect(verifyUsernameProof(root, entry.name, { dataRoot, tree: tree.proof(entry.name) })).toBe(entry.identity);
  for (const name of ["aa", "bob", "sam", "zz"])
    expect(verifyUsernameProof(root, name, { dataRoot, tree: tree.proof(name) })).toBeNull();
  expect(new ChainState().root()).toBe(emptyStateRoot);
  expect(verifyUsernameProof(emptyStateRoot, "max", new ChainState().usernameProof("max"))).toBeNull();
  for (const size of [1, 2, 4, 5, 8, 9, 17]) {
    const names = new Map(
      Array.from({ length: size }, (_, index) => [
        `user_${String(index).padStart(2, "0")}`,
        String(index % 10).repeat(64),
      ]),
    );
    const current = new UsernameTree(names);
    const root = stateCommitment(dataRoot, current.root);
    for (const [name, id] of names)
      expect(verifyUsernameProof(root, name, { dataRoot, tree: current.proof(name) })).toBe(id);
  }
});

test("username verification rejects altered answers, paths, tree sizes and nonadjacent absence bounds", () => {
  const dataRoot = "d".repeat(64);
  const tree = new UsernameTree(
    new Map([
      ["amy", "1".repeat(64)],
      ["max", "2".repeat(64)],
      ["zoe", "3".repeat(64)],
    ]),
  );
  const root = stateCommitment(dataRoot, tree.root);
  const present: UsernameProof = { dataRoot, tree: tree.proof("zoe") };
  if (present.tree.kind !== "present") throw new Error("Missing fixture membership");
  const member = present.tree.member;
  for (const changed of [
    { ...present, dataRoot: "e".repeat(64) },
    {
      ...present,
      tree: { kind: "present", member: { ...member, entry: { ...member.entry, identity: "4".repeat(64) } } },
    },
    { ...present, tree: { kind: "present", member: { ...member, index: 1 } } },
    { ...present, tree: { kind: "present", member: { ...member, size: 4 } } },
    { ...present, tree: { kind: "present", member: { ...member, siblings: member.siblings.slice(1) } } },
    { ...present, tree: { kind: "present", member: { ...member, siblings: [...member.siblings, dataRoot] } } },
  ])
    expect(() => verifyUsernameProof(root, "zoe", changed)).toThrow();
  expect(() => verifyUsernameProof(root, "max", present)).toThrow("another name");
  const first = tree.proof("amy");
  if (first.kind !== "present") throw new Error("Missing first fixture membership");
  expect(() =>
    verifyUsernameProof(root, "nick", { dataRoot, tree: { kind: "absent", left: first.member, right: member } }),
  ).toThrow("adjacent");
  expect(() =>
    verifyUsernameProof(root, "zz", { dataRoot, tree: { kind: "absent", left: first.member, right: null } }),
  ).toThrow("right neighbor");
  expect(() =>
    verifyUsernameProof(root, "aa", { dataRoot, tree: { kind: "absent", left: null, right: member } }),
  ).toThrow("left neighbor");
  expect(() =>
    verifyUsernameProof(root, "max", { dataRoot, tree: { kind: "absent", left: null, right: null } }),
  ).toThrow("finalized state");
});
