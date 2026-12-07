import assert from "node:assert/strict";
import test from "node:test";
import {
  allMask, checkSolvency, costDelta, fee, maskIndices, MathError, maximumLiability, potential,
  projectPrices, quoteLpExit, quoteTrade, reserveBound, signedCeilDiv, validateWrapperMask, winnerIndex,
} from "../src/index.ts";

const b = 4_000_000n;
const zero = [0n, 0n, 0n, 0n];
const paddedZero = [...zero, ...zero];
const u64Max = 2n ** 64n - 1n;

test("PROTOCOL §7: reserve, potential, prices, gross, fee and next state", () => {
  assert.equal(reserveBound(b, 4), 1_500_000n);
  assert.deepEqual(potential(zero, b), { k: 4, numerator: -16_000_000_000_000n });
  const prices = projectPrices(zero, b);
  assert.deepEqual(prices.numerators, [b, b, b, b, ...zero]);
  assert.equal(prices.denominator, 16_000_000n);
  assert.equal(prices.maskNumerator(0b0101), 8_000_000n);
  const buy = quoteTrade(zero, zero, b, 20, 1, 1_000_000n, "buy");
  const next = [1_000_000n, ...paddedZero.slice(1)];
  assert.deepEqual(buy, { side: "buy", gross: 343_750n, fee: 688n, cash: 344_438n, qNext: next, lNext: next });
  assert.deepEqual(projectPrices(buy.qNext.slice(0, 4), b).numerators,
    [7_000_000n, 3_000_000n, 3_000_000n, 3_000_000n, ...zero]);
  const sell = quoteTrade(buy.qNext.slice(0, 4), buy.lNext.slice(0, 4), b, 20, 1, 1_000_000n, "sell");
  assert.deepEqual(sell, { side: "sell", gross: -343_750n, fee: 688n, cash: 343_062n, qNext: paddedZero, lNext: paddedZero });
  assert.equal(costDelta(zero, zero.map(() => 1_000_000n), b), 1_000_000n);
});

test("independent exhaustive support check with ties, signed quantities and zero prices", () => {
  const values = [-b, -b / 2n, 0n, b / 2n, b];
  for (const a of values) for (const c of values) for (const d of values) {
    const q = [a, c, d];
    const prices = projectPrices(q, b);
    const subsets = [1, 2, 3, 4, 5, 6, 7].map(mask => {
      const chosen = maskIndices(mask, 3);
      const k = BigInt(chosen.length);
      const threshold = chosen.reduce((sum, i) => sum + q[i], 0n) - b;
      return { mask, k, nums: q.map(x => k * x - threshold) };
    });
    const admissible = subsets.filter(({ mask, nums }) =>
      nums.every((x, i) => (x > 0n) === ((mask & (1 << i)) !== 0)));
    assert.equal(admissible.length, 1);
    assert.equal(prices.denominator, admissible[0].k * b);
    assert.deepEqual(prices.numerators.slice(0, 3), admissible[0].nums.map(x => x > 0n ? x : 0n));
    assert.equal(prices.maskNumerator(5) + prices.maskNumerator(2), prices.denominator);
  }
  assert.equal(costDelta([3_000_000n, -2_000_000n, 500_000n], [4_000_000n, -1_000_000n, 1_500_000n], b),
    1_000_000n);
});

test("rounding respects signed ceil and rejects overflow and zero-value trades", () => {
  assert.equal(signedCeilDiv(-7n, 2n), -3n);
  assert.equal(signedCeilDiv(-6n, 2n), -3n);
  assert.equal(signedCeilDiv(-1n, 3n), 0n);
  assert.equal(signedCeilDiv(7n, 2n), 4n);
  assert.equal(signedCeilDiv(-(2n ** 127n), 1n), -(2n ** 127n));
  assert.throws(() => signedCeilDiv(7n, 0n), { name: "Overflow" });
  assert.throws(() => signedCeilDiv(2n ** 127n, 1n), { name: "Overflow" });
  assert.equal(fee(-1n, 1), 1n);
  assert.throws(() => fee(-(2n ** 127n), 2), { name: "Overflow" });
  assert.throws(() => fee(1n, 101), { name: "InvalidFee" });
  assert.throws(() => quoteTrade([b + 1n, 0n], [0n, 0n], b, 0, 2, 1n, "buy"), { name: "ZeroQuote" });
  assert.throws(() => quoteTrade([b + 1n, 0n], [1n, 0n], b, 1, 1, 1n, "sell"), { name: "ZeroPayout" });
});

test("mask and state bounds reject invalid quotes by exact Rust error name", () => {
  assert.equal(allMask(8), 255);
  assert.deepEqual(maskIndices(0b10100100, 8), [2, 5, 7]);
  assert.throws(() => validateWrapperMask(2, 4), { name: "InvalidMask" });
  assert.throws(() => validateWrapperMask(15, 4), { name: "InvalidMask" });
  assert.throws(() => maskIndices(2 ** 32 + 1, 4), { name: "InvalidMask" });
  assert.throws(() => quoteTrade(zero, zero, b, 0, 15, 1n, "buy"), { name: "InvalidMask" });
  assert.throws(() => quoteTrade(zero, zero, b, 0, 1, 0n, "buy"), { name: "InvalidAmount" });
  assert.throws(() => quoteTrade(zero, zero, b, 0, 1, 1n, "sell"), { name: "LiabilityBound" });
  assert.throws(() => quoteTrade([-1n, 0n], [0n, 0n], b, 0, 1, 10n ** 12n, "sell"), { name: "InvalidQuantity" });
  assert.throws(() => quoteTrade([10n ** 12n, 0n], [0n, 0n], b, 0, 1, 1n, "buy"), { name: "InvalidQuantity" });
  assert.throws(() => projectPrices([0n], b), { name: "InvalidOutcomeCount" });
  assert.throws(() => reserveBound(b - 3_000_001n, 4), { name: "InvalidLiquidity" });
  assert.throws(() => checkSolvency(6n, [6n, 7n]), (err: unknown) =>
    err instanceof MathError && err.code === "InsufficientReserve");
  assert.equal(maximumLiability([3n, 7n, 1n]), 7n);
  assert.equal(checkSolvency(7n, [6n, 7n]), undefined);
});

test("winner equality and LP exit preserve exact u64 and u128 values", () => {
  const strike = 9_007_199_254_740_993n;
  assert.deepEqual([0n, strike, strike + 1n, u64Max].map(x => winnerIndex([strike], x)), [0, 0, 1, 1]);
  assert.throws(() => winnerIndex([1n, 1n], 1n), { name: "InvalidStrikes" });
  assert.equal(quoteLpExit(1_000n, 401n, 3n, 1n), 199n);
  assert.equal(quoteLpExit(1_000n, 401n, 3n, 3n), 599n);
  assert.equal(quoteLpExit(u64Max, 1n, u64Max, u64Max - 1n), u64Max - 2n);
  assert.equal(quoteLpExit(u64Max, u64Max, u64Max, 1n), 0n);
  assert.throws(() => quoteLpExit(1n, 2n, 1n, 1n), { name: "InsufficientReserve" });
  assert.throws(() => quoteLpExit(1n, 0n, 1n, 2n), { name: "InvalidAmount" });
});
