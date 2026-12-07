import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PublicKey } from "@solana/web3.js";
import {
  buildScenarioProof, potential, projectPrices, quoteLpExit, quoteTrade, reserveBound, scenarioLeaf, winnerIndex,
} from "../src/index.ts";
import type { Side } from "../src/index.ts";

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

function small(value: string, max: bigint): number {
  const n = decimal(value);
  assert.ok(n >= 0n && n <= max);
  return Number(n);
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
  name: string; group: string; expiry: string; leaf_index: string;
  observations: { price: string; nonce: string }[];
  expect: { root: string; siblings: string[]; leaf: string };
};

function hex(bytes: Uint8Array): string { return Buffer.from(bytes).toString("hex"); }

test("committed scenario fixtures", { skip: scenarioFiles.length === 0 && "S05 fixtures not present" }, async t => {
  for (const path of scenarioFiles) {
    const { version, cases }: { version: number; cases: ScenarioCase[] } = JSON.parse(readFileSync(`${cwd}/${path}`, "utf8"));
    assert.equal(version, 1);
    assert.ok(cases.length > 0, path);
    for (const c of cases) await t.test(c.name, () => {
      const group = new PublicKey(c.group);
      const expiry = decimal(c.expiry);
      const index = small(c.leaf_index, 65535n);
      const observations = c.observations.map(o => {
        assert.match(o.nonce, /^[a-f0-9]{64}$/i);
        return { price: decimal(o.price), nonce: Buffer.from(o.nonce, "hex") };
      });
      const proof = buildScenarioProof(group, expiry, observations, index);
      assert.equal(hex(scenarioLeaf(group, index, expiry, observations[index])), c.expect.leaf);
      assert.equal(hex(proof.root), c.expect.root);
      assert.deepEqual(proof.siblings.map(hex), c.expect.siblings);
    });
  }
});
