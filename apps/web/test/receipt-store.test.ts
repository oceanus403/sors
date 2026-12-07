import assert from "node:assert/strict";
import { test } from "node:test";
import { pendingActionName } from "../src/lib/action-names.ts";
import { canDismissReceipt, initialReceiptStore, RECEIPT_LIMIT, receiptReducer } from "../src/lib/receipt-store.ts";
import type { Receipt } from "../src/lib/transaction-state.ts";
import { slippageError } from "./idl-errors.ts";

const id = 1;
const scope = "devnet:wallet";
const checkStatus = () => {};
const acknowledge = () => {};

test("checking an earlier signature never confirms the blocked new action", () => {
  const earlier = 1;
  const blocked = 2;
  const recovery = 3;
  const signature = "earlier-buy-signature";
  let state = receiptReducer(initialReceiptStore, { type: "start", id: earlier, scope });
  state = receiptReducer(state, { type: "update", id: earlier,
    receipt: { phase: "Unconfirmed — submission status unknown", signature, checkStatus } });
  state = receiptReducer(state, { type: "release", id: earlier });
  state = receiptReducer(state, { type: "start", id: blocked, scope });

  const confirmation: Receipt = { phase: "Confirmed", signature };
  const blockedReceipt: Receipt = {
    phase: `Pending: ${pendingActionName("buy market-address")}`,
    checkStatus() {
      state = receiptReducer(state, { type: "start", id: recovery, scope });
      state = receiptReducer(state, { type: "update", id: recovery, receipt: { phase: "Confirming", signature } });
      assert.equal(receiptReducer(state, { type: "update", id: blocked, receipt: confirmation }), state);
      state = receiptReducer(state, { type: "update", id: recovery, receipt: confirmation });
      state = receiptReducer(state, { type: "release", id: recovery });
    },
  };
  assert.equal(blockedReceipt.phase, "Pending: Buy");
  state = receiptReducer(state, { type: "update", id: blocked, receipt: blockedReceipt });
  state = receiptReducer(state, { type: "release", id: blocked });
  assert.equal(state.submission.locked, false);
  state.entries.find((entry) => entry.id === blocked)?.checkStatus?.();
  assert.deepEqual(state.entries, [
    { ...confirmation, id: recovery, scope },
    { ...blockedReceipt, id: blocked, scope },
  ]);
});

test("an acknowledgement failure is visible on the invalid receipt and can be retried", () => {
  const receipt: Receipt = { phase: "Invalid recovery record", acknowledge };
  let state = receiptReducer(initialReceiptStore, { type: "start", id, scope });
  state = receiptReducer(state, { type: "update", id, receipt });
  state = receiptReducer(state, { type: "release", id });
  const error = "Can't clear pending transaction.";
  state = receiptReducer(state, { type: "acknowledge-invalid", id, error });
  assert.deepEqual(state.entries, [{ ...receipt, error, id, scope }]);
  assert.equal(canDismissReceipt(state, id), false);
  state = receiptReducer(state, { type: "acknowledge-invalid", id });
  assert.deepEqual(state.entries, []);
});

test("one receipt follows signing, ambiguous sends, confirmation checks and expiry acknowledgement", () => {
  let state = receiptReducer(initialReceiptStore, { type: "start", id, scope });
  assert.equal(state.entries[0].phase, "Preparing");
  assert.equal(receiptReducer(state, { type: "start", id: 2, scope }), state);
  for (const receipt of [
    { phase: "Awaiting wallet" },
    { phase: "Submitting", signature: "sig" },
    { phase: "Unconfirmed — submission status unknown", signature: "sig", checkStatus },
    { phase: "Confirming", signature: "sig" },
    { phase: "Unconfirmed — status unknown", signature: "sig", checkStatus },
    { phase: "Confirming", signature: "sig" },
    { phase: "Expired — status unverifiable", signature: "sig", acknowledge },
  ] satisfies Receipt[]) {
    state = receiptReducer(state, { type: "update", id, receipt });
    assert.deepEqual(state.entries, [{ ...receipt, id, scope }]);
    assert.equal(canDismissReceipt(state, id), false);
    assert.equal(receiptReducer(state, { type: "dismiss", id }), state);
    if (receipt.checkStatus) {
      const released = receiptReducer(state, { type: "release", id });
      assert.equal(released.submission.locked, false);
      assert.equal(canDismissReceipt(released, id), false);
    } else assert.equal(receiptReducer(state, { type: "release", id }), state);
  }
  state = receiptReducer(state, { type: "update", id, receipt: { phase: "Expired — status unverifiable", signature: "sig" } });
  state = receiptReducer(state, { type: "release", id });
  assert.equal(state.submission.locked, false);
  assert.equal(canDismissReceipt(state, id), true);
  assert.deepEqual(receiptReducer(state, { type: "dismiss", id }).entries, []);
});

for (const receipt of [
  { phase: "Confirmed", signature: "sig" },
  { phase: "Wallet rejected", error: "Declined" },
  { phase: "On-chain failure", signature: "sig", error: `${slippageError.name} (${slippageError.code})` },
  { phase: "Rejected before submission", error: "The RPC rejected the transaction before submission." },
  { phase: "Error", error: "Could not verify network" },
] satisfies Receipt[]) {
  test(`${receipt.phase} is retained and dismissible only after release`, () => {
    const started = receiptReducer(initialReceiptStore, { type: "start", id, scope });
    const terminal = receiptReducer(started, { type: "update", id, receipt });
    assert.equal(canDismissReceipt(terminal, id), false);
    const released = receiptReducer(terminal, { type: "release", id });
    assert.equal(released.submission.locked, false);
    assert.deepEqual(released.entries, [{ ...receipt, id, scope }]);
    assert.equal(canDismissReceipt(released, id), true);
    assert.equal(receiptReducer(released, { type: "update", id, receipt: { phase: "Submitting" } }), released);
    assert.deepEqual(receiptReducer(released, { type: "dismiss", id }).entries, []);
  });
}

test("deduplicates restored signatures within their scope and caps recent receipts", () => {
  let state = initialReceiptStore;
  for (let id = 1; id <= RECEIPT_LIMIT + 3; id++) {
    const receipt = { phase: "Confirmed", signature: id < 4 ? "restored" : String(id) } as const;
    const scope = id === 2 ? "localnet:genesis:wallet" : "devnet:wallet";
    state = receiptReducer(state, { type: "start", id, scope });
    state = receiptReducer(state, { type: "update", id, receipt });
    state = receiptReducer(state, { type: "release", id });
    if (id === 3) assert.deepEqual(state.entries.map((entry) => entry.id), [3, 2]);
  }
  assert.equal(state.entries.length, RECEIPT_LIMIT);
  assert.equal(state.entries[0].id, RECEIPT_LIMIT + 3);
  const notice = { type: "notice", id: RECEIPT_LIMIT + 4, scope, error: "Unable to read the saved transaction status." } as const;
  state = receiptReducer(state, notice);
  assert.equal(state.entries[0].error, notice.error);
  assert.equal(receiptReducer(state, { ...notice, id: notice.id + 1 }), state);
});
