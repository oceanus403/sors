import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { PublicKey } from "@solana/web3.js";
import { buildScenarioProof, scenarioLeaf, scenarioNode, scenarioRootFromProof } from "../src/index.ts";

const key = new PublicKey(new Uint8Array(32).fill(42));
const expiry = -2n;
const observations = [1n, 2n, 3n, 18_446_744_073_709_551_615n].map(
  (price, i) => ({ price, nonce: new Uint8Array(32).fill(i) }),
);

function hash(...parts: Buffer[]) {
  const digest = createHash("sha256");
  for (const part of parts) digest.update(part);
  return digest.digest();
}

test("scenario proof uses exact signed/unsigned LE bytes and bottom-up indexed siblings", () => {
  const leaves = ["0100000000000000", "0200000000000000", "0300000000000000", "ffffffffffffffff"].map(
    (priceHex, i) => hash(Buffer.from("SORS_SCENARIO_LEAF_V1"), key.toBuffer(),
      Buffer.from(`0${i}000000feffffffffffffff${priceHex}`, "hex"), Buffer.alloc(32, i)),
  );
  const parent = (a: Buffer, b: Buffer) => hash(Buffer.from("SORS_SCENARIO_NODE_V1"), a, b);
  const left = parent(leaves[0], leaves[1]);
  const right = parent(leaves[2], leaves[3]);
  const root = parent(left, right);
  const expectedSiblings = [[leaves[1], right], [leaves[0], right], [leaves[3], left], [leaves[2], left]];
  for (let i = 0; i < leaves.length; i++) {
    const proof = buildScenarioProof(key, expiry, observations, i);
    assert.equal(proof.depth, 2);
    assert.equal(proof.leafIndex, i);
    assert.deepEqual(Buffer.from(scenarioLeaf(key, i, expiry, observations[i])), leaves[i]);
    assert.deepEqual(Buffer.from(proof.root), root);
    assert.deepEqual(proof.siblings.map(sibling => Buffer.from(sibling)), expectedSiblings[i]);
    assert.deepEqual(scenarioRootFromProof(key, i, expiry, observations[i], proof.siblings), proof.root);
    assert.notDeepEqual(scenarioRootFromProof(key, i, expiry + 1n, observations[i], proof.siblings), proof.root);
    assert.notDeepEqual(scenarioRootFromProof(key, i ^ 1, expiry, observations[i], proof.siblings), proof.root);
    assert.notDeepEqual(scenarioRootFromProof(PublicKey.default, i, expiry, observations[i], proof.siblings), proof.root);
  }
  assert.notDeepEqual(scenarioNode(left, right), scenarioNode(right, left));
});

test("scenario trees support depth zero and reject bad shape or integer widths", () => {
  const proof = buildScenarioProof(key, expiry, [observations[0]], 0);
  assert.deepEqual(proof, { root: scenarioLeaf(key, 0, expiry, observations[0]), siblings: [], depth: 0, leafIndex: 0 });
  assert.throws(() => buildScenarioProof(key, expiry, observations.slice(1), 0), RangeError);
  assert.throws(() => buildScenarioProof(key, expiry, observations, 4), RangeError);
  assert.throws(() => scenarioLeaf(key, 0, expiry, { ...observations[0], nonce: new Uint8Array(31) }), RangeError);
  assert.throws(() => scenarioLeaf(key, 0, 2n ** 63n, observations[0]), RangeError);
  assert.throws(() => scenarioLeaf(key, 0, expiry, { ...observations[0], price: 2n ** 64n }), RangeError);
  assert.throws(() => scenarioRootFromProof(key, 0, expiry, observations[0], Array(17).fill(new Uint8Array(32))), RangeError);
});
