import assert from "node:assert/strict";
import { test } from "node:test";
import { isDiscoveryMarket } from "../src/lib/discovery.ts";
import { amount, format, percent, strikePrice } from "../src/units.ts";
import type { GroupSummary } from "../src/protocol";
import devnet from "./fixtures/devnet-discovery.json" with { type: "json" };

test("discovery includes the six open Devnet scenario markets but excludes resolved and smoke groups", () => {
  for (const { address, label, status, expiry, discovery } of devnet.groups) {
    assert(status === "Open" || status === "Resolved");
    const group = { label, status, expiry: BigInt(expiry) } as const;
    assert.equal(isDiscoveryMarket(group, BigInt(devnet.clock)), discovery, address);
    if (label === "U09-DEMO") assert.equal(isDiscoveryMarket(group, group.expiry - 1n), false, address);
  }
});

test("discovery requires a recognized USD pair in an unexpired open group", () => {
  const group: Pick<GroupSummary, "label" | "status" | "expiry"> = { label: "BTC/USD", status: "Open", expiry: 100n };
  assert.equal(isDiscoveryMarket(group, 99n), true);
  assert.equal(isDiscoveryMarket(group, null), false);
  assert.equal(isDiscoveryMarket(group, 100n), false);
  for (const label of ["BTC", "TEST", "ETHFI/USD SCN", "BTC/EUR SCN", "BTC/USD TEST", "TEST BTC/USD SCN"]) {
    assert.equal(isDiscoveryMarket({ ...group, label }, 99n), false);
  }
  for (const status of ["Funding", "Frozen", "Resolved", "Canceled"] as const) {
    assert.equal(isDiscoveryMarket({ ...group, status }, 99n), false);
  }
});

test("formats exact base units without insignificant zeros", () => {
  assert.equal(format(0n), "0");
  assert.equal(format(1n), "0.000001");
  assert.equal(format(-1_500_000n), "-1.5");
  assert.equal(format(1n, 9), "0.000000001");
  assert.equal(format(18_446_744_073_709_551_615n), "18,446,744,073,709.551615");
  assert.equal(strikePrice(90_000_000_000n, "BTC/USD"), "$90,000");
  assert.equal(strikePrice(2_400_000_000n, "ETH/USD SCN"), "$2,400");
  assert.equal(strikePrice(90_000_000_001n, "BTC/eur SCN"), "90,000.000001 EUR");
  assert.equal(strikePrice(90_000_000_000n, "BTC/EUR-REF SCN"), "90,000 BTC/EUR-REF");
  assert.equal(strikePrice(90_000_000_000n, "DEMO"), "90,000");
  assert.equal(percent({ numerator: 1n, denominator: 8n }), "12.5%");
  assert.equal(percent({ numerator: -1n, denominator: 8n }), "-12.5%");
  assert.equal(amount("1.000000"), 1_000_000n);
});
