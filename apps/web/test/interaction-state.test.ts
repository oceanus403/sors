import assert from "node:assert/strict";
import { test } from "node:test";
import { PublicKey } from "@solana/web3.js";
import { bindContextualAction, contextualActions } from "../src/lib/contextual-actions.ts";
import { initialMarketOrder, initialOrderSheet, marketOrderReducer, orderSheetReducer, orderSheetWithReceipt } from "../src/lib/order-sheet.ts";
import { startPolling } from "../src/lib/polling.ts";
import { marketPath, marketTradePath, readRoute } from "../src/lib/routes.ts";

test("trade links and outcome actions select the interval and direction and open the order sheet", () => {
  const address = PublicKey.default;
  assert.deepEqual(initialMarketOrder(4).selection.selectedAtoms, new Set());
  const plain = initialMarketOrder(4, 5);
  assert.equal(plain.sheet.phase, "closed");
  assert.deepEqual(plain.selection.selectedAtoms, new Set([0, 2]));
  for (const direction of ["buy", "sell"] as const) {
    const entry = { atom: 1, direction };
    const route = readRoute(new URL("https://app.example/#" + marketTradePath(address, entry)));
    assert("trade" in route);
    const expected = { selection: { selectedAtoms: new Set([1]), direction }, sheet: { phase: "editing" } };
    assert.deepEqual(initialMarketOrder(4, undefined, route.trade), expected);
    assert.deepEqual(marketOrderReducer(plain, { type: "trade", entry }), expected);
  }
  const legacy = readRoute(new URL("https://app.example/#" + marketPath(address) + "?interval=2"));
  assert.deepEqual("trade" in legacy && legacy.trade, { atom: 2, direction: "buy" });
  assert.equal(initialMarketOrder(4, undefined, { atom: 4, direction: "sell" }).sheet.phase, "closed");
  const submitting = { ...plain, sheet: { phase: "submitting", id: 1 } } as const;
  assert.equal(marketOrderReducer(submitting, { type: "trade", entry: { atom: 1, direction: "sell" } }), submitting);
});

test("the order sheet follows only its own receipt and cannot close while actively submitting", () => {
  const editing = orderSheetReducer(initialOrderSheet, { type: "edit" });
  const review = orderSheetReducer(editing, { type: "review" });
  assert.equal(orderSheetReducer(review, { type: "edit" }).phase, "editing");
  assert.equal(orderSheetReducer(editing, { type: "submit", id: 1 }), editing);
  const submitting = orderSheetReducer(review, { type: "submit", id: 1 });
  assert.deepEqual(submitting, { phase: "submitting", id: 1 });
  assert.equal(orderSheetReducer(submitting, { type: "close" }), submitting);
  const confirming = { phase: "Confirming", id: 1, scope: "devnet" } as const;
  assert.equal(orderSheetWithReceipt(submitting, confirming, true), submitting);
  assert.equal(orderSheetWithReceipt(submitting, { ...confirming, id: 2 }, false), submitting);
  for (const receipt of [
    { ...confirming, phase: "Unconfirmed — submission status unknown", checkStatus: () => {} },
    { ...confirming, phase: "Expired — status unverifiable", acknowledge: () => {} },
    { ...confirming, phase: "Confirmed" },
  ] as const) {
    assert.deepEqual(orderSheetWithReceipt(submitting, receipt, receipt.phase !== "Confirmed"), { phase: "receipt", id: 1 });
  }
  const receipt = orderSheetReducer(submitting, { type: "settle", id: 1 });
  assert.equal(orderSheetReducer(receipt, { type: "close" }), initialOrderSheet);
});

test("context suggests lifecycle actions without treating holdings as authorization", () => {
  assert.deepEqual(contextualActions({ configured: false }).actions, []);
  assert.deepEqual(contextualActions({ configured: false, localDeployment: true }).actions, ["initializeConfig"]);
  assert.deepEqual(contextualActions({ configured: true }).actions, ["faucet", "initializeGroup"]);
  assert.deepEqual(contextualActions({ phase: "Funding", beforeExpiry: false }).actions, ["cancelGroup"]);
  assert.deepEqual(contextualActions({ phase: "Open", wrapper: null }).actions, ["buy", "sell", "split", "merge", "initializeWrapper"]);
  assert.deepEqual(contextualActions({ phase: "Open", wrapper: { active: false, balance: null, initialized: 0 } }).actions.slice(-2),
    ["initializeWrapperEscrow", "activateWrapper"]);
  const market = { status: "Open", winner: null, inventory: { atoms: [0n, 0n], shares: 0n, collateral: 0n } } as const;
  assert.deepEqual(contextualActions({ phase: "Frozen", market: { ...market, inventory: null } }).actions, ["resolve", "freeze"]);
  const result = contextualActions({
    phase: "Resolved", market: { ...market, status: "Resolved", winner: 1, inventory: { ...market.inventory, atoms: [2n, 0n] } },
    wrapper: { active: true, balance: 4n, initialized: 3 },
  });
  assert.deepEqual(result.actions, ["redeem", "lpExit", "unwrap"]);
  assert.equal(result.availableAmounts.winner, 0n);
  assert.equal(result.availableAmounts.wrapper, 4n);
  const run = bindContextualAction((input) => input);
  assert.deepEqual(run({ kind: "unwrap", amount: 1n }, 3),
    { action: { kind: "unwrap", amount: 1n }, group: undefined, wrapperMask: 3 });
});

test("polling reads immediately, skips overlapping and hidden ticks, and stops on cleanup", async () => {
  let calls = 0;
  let tick!: () => void;
  let finish!: () => void;
  let stopped = false;
  let visible = true;
  const stop = startPolling(() => {
    calls++;
    return new Promise<void>((resolve) => { finish = resolve; });
  }, (callback) => {
    tick = callback;
    return () => { stopped = true; };
  }, () => visible);
  tick();
  assert.equal(calls, 1);
  finish();
  await Promise.resolve();
  visible = false;
  tick();
  assert.equal(calls, 1);
  visible = true;
  tick();
  assert.equal(calls, 2);
  finish();
  await Promise.resolve();
  stop();
  tick();
  assert(stopped);
  assert.equal(calls, 2);
});
