import assert from "node:assert/strict";
import { test } from "node:test";
import { allMask, projectPrices } from "@sors/sdk";
import { initialOutcomeSelection, outcomeMask, outcomeSelectionReducer, selectedIntervalDescription, selectedIntervalRanges, selectedMarginalPrice } from "../src/lib/outcome-selection.ts";
import { amount, intervals, percent } from "../src/units.ts";
import type { Group } from "../src/protocol.ts";

test("merges every interval mask for n=2..8 without changing membership or boundaries", () => {
  function bounds(label: string) {
    const units = (value: string) => amount(value.replaceAll(",", ""));
    if (label === "All prices") return { lower: null, upper: null };
    const below = /^\$([\d,.]+) or below$/.exec(label);
    if (below) return { lower: null, upper: units(below[1]) };
    const above = /^Above \$([\d,.]+)(?: through \$([\d,.]+))?$/.exec(label);
    assert(above, label);
    return { lower: units(above[1]), upper: above[2] ? units(above[2]) : null };
  }
  let masks = 0;
  for (let n = 2; n <= 8; n++) {
    const strikes = Array.from({ length: n - 1 }, (_, i) => 90_000_000_000n + BigInt(i) * 20_000_000_000n);
    for (let mask = 0; mask <= allMask(n); mask++) {
      masks++;
      const ranges = selectedIntervalRanges(strikes, mask);
      const label = selectedIntervalDescription(strikes, mask, "BTC/USD");
      assert.deepEqual(label ? label.split(/ or (?=Above |\$)/).map(bounds) : [], ranges);
      assert.equal(ranges.length, (mask & ~(mask << 1)).toString(2).replace(/0/g, "").length);
      for (let i = 0; i < n; i++) {
        const upper = strikes[i] ?? strikes.at(-1)! + 2n;
        for (const price of [upper - 1n, upper]) {
          assert.equal(ranges.some(({ lower, upper }) => (lower === null || price > lower) && (upper === null || price <= upper)), Boolean(mask & (1 << i)));
        }
      }
    }
  }
  assert.equal(masks, 508);
  assert.deepEqual(intervals([90_000_000_000n, 110_000_000_000n], "BTC/USD"),
    ["$90,000 or below", "Above $90,000 through $110,000", "Above $110,000"]);
  const strikes = [2_400_000_000n, 2_800_000_000n, 3_000_000_000n];
  assert.equal(selectedIntervalDescription(strikes, 6, "ETH/USD"), "Above $2,400 through $3,000");
  assert.equal(selectedIntervalDescription(strikes, 7, "ETH/USD"), "$3,000 or below");
  assert.equal(selectedIntervalDescription(strikes, 9, "ETH/USD"), "$2,400 or below or Above $3,000");
  assert.deepEqual(intervals([90_000_000_000n, 110_000_000_000n], "BTC/EUR SCN"),
    ["90,000 EUR or below", "Above 90,000 EUR through 110,000 EUR", "Above 110,000 EUR"]);
  assert.equal(selectedIntervalDescription(strikes, 6, "ETH/EUR"), "Above 2,400 EUR through 3,000 EUR");
});

test("the open complete set has a marginal price of exactly 100%, unlike an empty selection", () => {
  for (let n = 2; n <= 8; n++) {
    const prices = projectPrices(Array<bigint>(n).fill(0n), 1_000_000n);
    const group = { q: Array<bigint>(n).fill(0n), b: 1_000_000n } as Group;
    const protocol = { maskPrice: (_group: Group, mask: number) => ({ numerator: prices.maskNumerator(mask), denominator: prices.denominator }) };
    const complete = selectedMarginalPrice(protocol, group, allMask(n), true)!;
    assert.equal(complete.numerator, complete.denominator);
    assert.equal(percent(complete), "100%");
    assert.equal(selectedMarginalPrice(protocol, group, 0, true), null);
    assert.equal(selectedMarginalPrice(protocol, group, allMask(n), false), null);
  }
});
import { PublicKey } from "@solana/web3.js";
import { marketPath, readRoute } from "../src/lib/routes.ts";

test("wrapper market links seed exactly the selected intervals and reject invalid unions", () => {
  const path = marketPath(PublicKey.default, 5);
  const route = readRoute(new URL(`https://app.example/#${path}`));
  assert("initialMask" in route);
  assert.equal(route.initialMask, 5);
  assert.deepEqual(initialOutcomeSelection(4, 1, route.initialMask).selectedAtoms, new Set([0, 2]));
  for (const mask of [0, 1, 15, 17]) {
    assert.equal(outcomeMask(initialOutcomeSelection(4, 1, mask).selectedAtoms), 2);
  }
  assert(!("initialMask" in readRoute(new URL(`https://app.example/#${marketPath(PublicKey.default)}?mask=3.5`))));
});

test("initializes the requested atom or falls back to the first atom", () => {
  assert.deepEqual(initialOutcomeSelection(4, 2), { selectedAtoms: new Set([2]), direction: "buy" });
  for (const invalid of [-1, 4, 1.5]) assert.equal(outcomeMask(initialOutcomeSelection(4, invalid).selectedAtoms), 1);
});

test("chart and range actions toggle the same set without mutating the previous state", () => {
  const original = initialOutcomeSelection(8, 1);
  const combined = outcomeSelectionReducer(original, { type: "toggle", atom: 7 });
  assert.deepEqual(original.selectedAtoms, new Set([1]));
  assert.equal(outcomeMask(combined.selectedAtoms), 130);
  const toggledOff = outcomeSelectionReducer(combined, { type: "toggle", atom: 7 });
  const cleared = outcomeSelectionReducer(toggledOff, { type: "remove", atom: 1 });
  assert.equal(outcomeMask(cleared.selectedAtoms), 0);
  assert.equal(outcomeMask(outcomeSelectionReducer(cleared, { type: "remove", atom: 1 }).selectedAtoms), 0);
});

test("direction changes preserve the set; row shortcuts replace both together", () => {
  const original = initialOutcomeSelection(4, 0);
  const selling = outcomeSelectionReducer(original, { type: "direction", direction: "sell" });
  assert.equal(selling.selectedAtoms, original.selectedAtoms);
  assert.equal(selling.direction, "sell");
  assert.deepEqual(outcomeSelectionReducer(selling, { type: "select-only", atom: 2, direction: "buy" }),
    { selectedAtoms: new Set([2]), direction: "buy" });
});
