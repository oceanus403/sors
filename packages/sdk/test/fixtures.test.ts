import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { globSync, readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PublicKey } from "@solana/web3.js";
import {
  buildScenarioProof, potential, projectPrices, quoteLpExit, quoteTrade, reserveBound, scenarioLeaf,
  scenarioRootFromProof, SorsInstructions, winnerIndex,
} from "../src/index.ts";
import type { Group, Side } from "../src/index.ts";

const cwd = fileURLToPath(new URL("../../../tests/fixtures/", import.meta.url));
const scenarioFiles = globSync("scenarios/*.json", { cwd });

type FixtureCase<I, E> = I & { name: string } & ({ expect: E } | { error: string });

function mathFixture<I, E, R>(
  family: string, run: (input: I) => R, expected: (value: E, input: I) => NoInfer<R>,
): void {
  test(`M01 ${family}.json`, async t => {
    const path = `${cwd}/math/${family}.json`;
    const { version, cases }: { version: number; cases: FixtureCase<I, E>[] } = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(version, 1);
    assert.ok(cases.length > 0, path);
    for (const c of cases) await t.test(c.name, () => {
      if ("error" in c) {
        assert.equal(typeof c.error, "string");
        assert.throws(() => run(c), { name: c.error });
      } else {
        assert.deepEqual(run(c), expected(c.expect, c));
      }
    });
  });
}

function decimal(value: string): bigint {
  assert.equal(typeof value, "string", "fixture integer must be a decimal string");
  assert.match(value, /^-?\d+$/);
  return BigInt(value);
}

type TradeInput = { b: string; q: string[]; l: string[]; amount: string; mask: number; fee_bps: number; side: Side };
type TradeExpectation = { gross: string; fee: string; cash: string; q_next: string[]; l_next: string[] };

function expectedSlots(values: string[], n: number): bigint[] {
  assert.equal(values.length, n);
  return [...values.map(decimal), ...Array<bigint>(8 - n).fill(0n)];
}

mathFixture("trades", (c: TradeInput) => quoteTrade(
  c.q.map(decimal), c.l.map(decimal), decimal(c.b), c.fee_bps, c.mask, decimal(c.amount), c.side,
), (e: TradeExpectation, c) => ({
  side: c.side, gross: decimal(e.gross), fee: decimal(e.fee), cash: decimal(e.cash),
  qNext: expectedSlots(e.q_next, c.q.length), lNext: expectedSlots(e.l_next, c.l.length),
}));

type MarketInput = { q: string[]; b: string };

mathFixture("prices", (c: MarketInput) => {
  const { numerators, denominator } = projectPrices(c.q.map(decimal), decimal(c.b));
  return { numerators, denominator };
}, (e: { numerators: string[]; denominator: string }, c) => ({
  numerators: expectedSlots(e.numerators, c.q.length), denominator: decimal(e.denominator),
}));

function gcd(a: bigint, b: bigint): bigint {
  while (b !== 0n) [a, b] = [b, a % b];
  return a < 0n ? -a : a;
}

mathFixture("potential", (c: MarketInput) => {
  const b = decimal(c.b);
  const { numerator, k } = potential(c.q.map(decimal), b);
  const denominator = 2n * b * BigInt(k);
  const divisor = gcd(numerator, denominator);
  return { numerator: numerator / divisor, denominator: denominator / divisor, k };
}, (e: { numerator: string; denominator: string; k: number }) => ({
  numerator: decimal(e.numerator), denominator: decimal(e.denominator), k: e.k,
}));

mathFixture("reserve",
  (c: { b: string; n: number }) => reserveBound(decimal(c.b), c.n),
  (e: { reserve: string }) => decimal(e.reserve),
);

mathFixture("winner",
  (c: { strikes: string[]; price: string }) => winnerIndex(c.strikes.map(decimal), decimal(c.price)),
  (e: { winner: number }) => e.winner,
);

mathFixture("lp_exit",
  (c: { vault: string; winning_supply: string; lp_supply: string; shares: string }) => quoteLpExit(
    decimal(c.vault), decimal(c.winning_supply), decimal(c.lp_supply), decimal(c.shares),
  ),
  (e: { payout: string }) => decimal(e.payout),
);

type ScenarioCase = {
  name: string; group: string; expiry: string; leaf_index: number;
  price: string; nonce: string; depth: number; leaves: string[]; root: string; siblings: string[];
};

type CompactScenario = {
  version: number; group: string; expiry: string; depth: number; root: string;
  leaf_derivation: { price: string; nonce: string; canonical_index: number; canonical_price: string };
  proofs: { leaf_index: number; siblings: string[] }[];
};

function hex(bytes: Uint8Array): string { return Buffer.from(bytes).toString("hex"); }

function bytes32(value: string): Buffer {
  assert.match(value, /^[a-f0-9]{64}$/i);
  return Buffer.from(value, "hex");
}

function observations(depth: number, selected: number, price: bigint) {
  return Array.from({ length: 2 ** depth }, (_, i) => {
    const index = Buffer.alloc(4);
    index.writeUInt32LE(i);
    return { price: i === selected ? price : BigInt(i), nonce: createHash("sha256").update(index).digest() };
  });
}

test("committed scenario fixtures", async t => {
  assert.ok(scenarioFiles.length > 0, "No committed scenario fixtures found");
  for (const path of scenarioFiles) {
    const fixture: { version: number; cases: ScenarioCase[] } | CompactScenario =
      JSON.parse(readFileSync(`${cwd}/${path}`, "utf8"));
    assert.equal(fixture.version, 1);
    if ("leaf_derivation" in fixture) {
      await t.test(path, () => {
        const { group, expiry, depth, leaf_derivation: rules, root, proofs } = fixture;
        assert.equal(depth, 16);
        assert.equal(rules.price, "index_except_canonical");
        assert.equal(rules.nonce, "sha256_index_le_u32");
        const pubkey = new PublicKey(group);
        const timestamp = decimal(expiry);
        const derived = observations(depth, rules.canonical_index, decimal(rules.canonical_price));
        assert.deepEqual(proofs.map(p => p.leaf_index), [0, 1, 32767, 32768, rules.canonical_index, 65535]);
        for (const { leaf_index: index, siblings } of proofs) {
          assert.equal(siblings.length, depth);
          const built = buildScenarioProof(pubkey, timestamp, derived, index);
          assert.equal(hex(built.root), root);
          assert.deepEqual(built.siblings.map(hex), siblings);
          assert.equal(hex(scenarioRootFromProof(pubkey, index, timestamp, derived[index], siblings.map(bytes32))), root);
        }
      });
      continue;
    }
    assert.ok(fixture.cases.length > 0, path);
    for (const c of fixture.cases) await t.test(c.name, () => {
      const group = new PublicKey(c.group);
      const expiry = decimal(c.expiry);
      const index = c.leaf_index;
      assert.ok(Number.isInteger(index) && index >= 0 && index < 2 ** c.depth);
      if (path === "scenarios/invalid.json") {
        const observation = { price: decimal(c.price), nonce: bytes32(c.nonce) };
        const siblings = c.siblings.map(bytes32);
        const state: Group = {
          version: 1, bump: 0, status: "Frozen", n: 2, fee_bps: 0, depth: c.depth,
          atom_init_mask: 3, lp_mint_bump: 0, atom_mint_bumps: Array(8).fill(0),
          asset_label_len: 1, asset_label: [88, ...Array(11).fill(0)], creator: group, group_id: 0n,
          expiry, strikes: [100n, ...Array<bigint>(6).fill(0n)], b: 1_000_000n, root: bytes32(c.root),
          leaf_index: index, q: Array<bigint>(8).fill(0n), l: Array<bigint>(8).fill(0n),
          winner: null, terminal_price: null,
        };
        assert.throws(() => new SorsInstructions().buildResolve({ address: group, state }, PublicKey.default,
          observation, siblings), { message: "InvalidProof" });
        if (c.siblings.length !== c.depth) {
          assert.equal(c.siblings.length, c.depth + (c.name === "invalid_missing_sibling" ? -1 : 1));
        } else {
          assert.notEqual(hex(scenarioRootFromProof(group, index, expiry, observation, siblings)), c.root);
        }
        return;
      }
      const derived = observations(c.depth, index, decimal(c.price));
      assert.equal(hex(derived[index].nonce), c.nonce);
      assert.deepEqual(derived.map((o, i) => hex(scenarioLeaf(group, i, expiry, o))), c.leaves);
      const proof = buildScenarioProof(group, expiry, derived, index);
      assert.equal(hex(proof.root), c.root);
      assert.deepEqual(proof.siblings.map(hex), c.siblings);
    });
  }
});
