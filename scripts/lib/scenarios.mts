import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { PublicKey } from "@solana/web3.js";
import { buildScenarioProof } from "@sors/sdk";

export type ProofDepth = 0 | 16;

function readFixture(depth: ProofDepth) {
  const fixture = JSON.parse(readFileSync(new URL(
    `../../tests/fixtures/scenarios/depth-${depth}.json`, import.meta.url,
  ), "utf8"));
  assert.equal(fixture.version, 1);
  return fixture;
}

export function demoScenario(depth: ProofDepth, group: PublicKey, expiry: bigint) {
  const fixture = readFixture(depth);
  if (depth === 0) {
    const observation = { price: BigInt(fixture.cases[0].price), nonce: Buffer.from(fixture.cases[0].nonce, "hex") };
    return { observation, proof: buildScenarioProof(group, expiry, [observation], 0) };
  }

  const rule = fixture.leaf_derivation;
  assert.equal(fixture.depth, depth);
  assert.equal(rule.price, "index_except_canonical");
  assert.equal(rule.nonce, "sha256_index_le_u32");
  const index = rule.canonical_index;
  const price = BigInt(rule.canonical_price);
  const observations = Array.from({ length: 2 ** depth }, (_, i) => {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32LE(i);
    return { price: i === index ? price : BigInt(i), nonce: createHash("sha256").update(bytes).digest() };
  });
  // The fixtures' observations are reusable, but their hashes bind the original group and expiry.
  return { observation: observations[index], proof: buildScenarioProof(group, expiry, observations, index) };
}
