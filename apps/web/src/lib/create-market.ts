import { buildScenarioProof, MAX_PROOF_DEPTH, MAX_FEE_BPS, reserveBound, scenarioRootFromProof, validateStrikes } from "@sors/sdk";
import type { PublicKey } from "@solana/web3.js";
import type { CreateGroup, Protocol } from "../protocol";
import { canonicalHex32, hex32, integer } from "../units.ts";
import { DisplayError } from "./errors.ts";

export type ScenarioProof = {
  group: string; expiry: string; leaf_index: number; depth: number; root: string;
  price: string; nonce: string; siblings: string[];
};
export type ScenarioDraft = ScenarioProof & { observations: { price: string; nonce: string }[] };
const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

export function generateScenario(group: PublicKey, expiry: bigint, prices: readonly bigint[], leafIndex: number) {
  const observations = prices.map((price) => ({ price, nonce: crypto.getRandomValues(new Uint8Array(32)) }));
  const proof = buildScenarioProof(group, expiry, observations, leafIndex);
  return {
    group: group.toBase58(), expiry: expiry.toString(), leaf_index: leafIndex, depth: proof.depth,
    root: hex(proof.root), price: observations[leafIndex].price.toString(), nonce: hex(observations[leafIndex].nonce),
    siblings: proof.siblings.map(hex),
    observations: observations.map(({ price, nonce }) => ({ price: price.toString(), nonce: hex(nonce) })),
  };
}

export function importScenario(group: PublicKey, expiry: bigint, value: unknown) {
  const draft = value as Partial<ScenarioDraft> | null;
  if (draft?.group !== group.toBase58() || draft.expiry !== expiry.toString() ||
    typeof draft.depth !== "number" || !Number.isInteger(draft.depth) || draft.depth < 0 || draft.depth > MAX_PROOF_DEPTH ||
    typeof draft.leaf_index !== "number" || !Number.isInteger(draft.leaf_index) || draft.leaf_index < 0 || draft.leaf_index >= 2 ** draft.depth ||
    typeof draft.root !== "string" || typeof draft.price !== "string" || typeof draft.nonce !== "string" ||
    !Array.isArray(draft.siblings) || draft.siblings.length !== draft.depth || draft.siblings.some((value) => typeof value !== "string")) {
    throw new DisplayError("The scenario does not match this market address and expiry, or its proof is malformed.");
  }
  if (!Array.isArray(draft.observations) || draft.observations.length !== 2 ** draft.depth) {
    throw new DisplayError("The scenario must include every observation in its tree.");
  }
  const observations = draft.observations.map((item) => {
    if (typeof item?.price !== "string" || typeof item.nonce !== "string") {
      throw new DisplayError("Malformed scenario observation.");
    }
    return { price: integer(item.price, "Scenario price"), nonce: hex32(item.nonce) };
  });
  const proof = buildScenarioProof(group, expiry, observations, draft.leaf_index);
  const observation = {
    price: integer(draft.price, "Scenario price"), nonce: hex32(draft.nonce),
  };
  const siblings = draft.siblings.map(hex32);
  const root = scenarioRootFromProof(group, draft.leaf_index, expiry, observation, siblings);
  const canonicalRoot = hex(root);
  if (canonicalRoot !== canonicalHex32(draft.root) || hex(proof.root) !== canonicalRoot) {
    throw new DisplayError("The scenario observations and proof do not match the root.");
  }
  const scenario: ScenarioDraft = {
    group: group.toBase58(), expiry: expiry.toString(), leaf_index: draft.leaf_index, depth: draft.depth,
    root: canonicalRoot, price: observation.price.toString(), nonce: hex(observation.nonce),
    siblings: siblings.map(hex), observations: observations.map(({ price, nonce }) => ({ price: price.toString(), nonce: hex(nonce) })),
  };
  return { root, depth: draft.depth, leafIndex: draft.leaf_index, canonicalRoot, scenario };
}

export const createSteps = ["asset", "ranges", "liquidity", "settlement", "review"] as const;
export type MarketDraft = Omit<CreateGroup, "root" | "depth" | "leafIndex">;
export function validateCreateStep(step: typeof createSteps[number], draft: MarketDraft, clock: bigint) {
  if (step === "asset") {
    if (!draft.label.trim() || draft.label.length > 12 || [...draft.label].some((char) => char.charCodeAt(0) > 127) ||
      draft.expiry <= clock || draft.expiry > (1n << 63n) - 1n) throw new DisplayError("Enter an asset and a valid future expiry.");
  } else if (step === "ranges") validateStrikes(draft.strikes);
  else if (step === "liquidity") {
    if (draft.feeBps < 0n || draft.feeBps > BigInt(MAX_FEE_BPS)) throw new DisplayError("Fee is outside the supported range.");
    return reserveBound(draft.b, draft.strikes.length + 1);
  }
}

export async function availableGroupAddress(protocol: Pick<Protocol, "groupAddress" | "hasGroup">, wallet: PublicKey, id: bigint) {
  const group = await protocol.groupAddress(wallet, id);
  if (await protocol.hasGroup(group)) throw new DisplayError("A market already exists for this group ID.");
  return group;
}

export async function reviewCreateMarket(protocol: Pick<Protocol, "groupAddress" | "hasGroup">, wallet: PublicKey,
  draft: MarketDraft, clock: bigint, scenario: unknown) {
  for (const step of createSteps.slice(0, 3)) validateCreateStep(step, draft, clock);
  const group = await availableGroupAddress(protocol, wallet, draft.id);
  const { root, depth, leafIndex } = importScenario(group, draft.expiry, scenario);
  return { group, params: { ...draft, root, depth, leafIndex } };
}
