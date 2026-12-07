import { sha256 } from "@noble/hashes/sha256";
import { PublicKey } from "@solana/web3.js";
import { Buffer } from "buffer";
import { inRange, I64_MIN, I64_MAX, U64_MAX, uint } from "./integers.ts";

export const MAX_PROOF_DEPTH = 16;
const LEAF_DOMAIN = Buffer.from("SORS_SCENARIO_LEAF_V1", "ascii");
const NODE_DOMAIN = Buffer.from("SORS_SCENARIO_NODE_V1", "ascii");

export interface ScenarioObservation {
  price: bigint;
  nonce: Uint8Array;
}

export function bytes32(bytes: Uint8Array): Uint8Array {
  if (!(bytes instanceof Uint8Array) || bytes.length !== 32) throw new RangeError("Expected 32 bytes");
  return bytes;
}

export function scenarioLeaf(
  group: PublicKey, leafIndex: number, expiry: bigint, { price, nonce }: ScenarioObservation,
): Uint8Array {
  if (!inRange(expiry, I64_MIN, I64_MAX)) throw new RangeError("expiry");
  if (!inRange(price, 0n, U64_MAX)) throw new RangeError("price");
  const fields = Buffer.alloc(20);
  fields.writeUInt32LE(uint(leafIndex, 0xffffffff, "leafIndex"), 0);
  fields.writeBigInt64LE(expiry, 4);
  fields.writeBigUInt64LE(price, 12);
  return sha256.create().update(LEAF_DOMAIN).update(group.toBytes()).update(fields).update(bytes32(nonce)).digest();
}

export function scenarioNode(left: Uint8Array, right: Uint8Array): Uint8Array {
  return sha256.create().update(NODE_DOMAIN).update(bytes32(left)).update(bytes32(right)).digest();
}

export interface ScenarioProof {
  readonly root: Uint8Array;
  readonly siblings: readonly Uint8Array[];
  readonly depth: number;
  readonly leafIndex: number;
}

export function buildScenarioProof(
  group: PublicKey, expiry: bigint, observations: readonly ScenarioObservation[], leafIndex: number,
): ScenarioProof {
  const count = observations.length;
  if (count < 1 || count > (1 << MAX_PROOF_DEPTH) || (count & (count - 1)) !== 0) {
    throw new RangeError("Scenario tree requires 2^depth observations, depth 0..16");
  }
  let index = uint(leafIndex, count - 1, "leafIndex");
  let level = Array.from(observations, (observation, i) => scenarioLeaf(group, i, expiry, observation));
  const siblings: Uint8Array[] = [];
  while (level.length > 1) {
    siblings.push(level[index ^ 1]);
    index >>= 1;
    const parents: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) parents.push(scenarioNode(level[i], level[i + 1]));
    level = parents;
  }
  return { root: level[0], siblings, depth: siblings.length, leafIndex };
}

export function scenarioRootFromProof(
  group: PublicKey, leafIndex: number, expiry: bigint, observation: ScenarioObservation,
  siblings: readonly Uint8Array[],
): Uint8Array {
  const depth = uint(siblings.length, MAX_PROOF_DEPTH, "depth");
  uint(leafIndex, (1 << depth) - 1, "leafIndex");
  return siblings.reduce((node, sibling, i) => (leafIndex & (1 << i)) === 0
    ? scenarioNode(node, sibling) : scenarioNode(sibling, node), scenarioLeaf(group, leafIndex, expiry, observation));
}
