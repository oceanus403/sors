import type { Action } from "../protocol";

export const actionNames: Record<Action["kind"], string> = {
  initializeConfig: "Initialize deployment", faucet: "Get tUSDC", initializeGroup: "Create market",
  initializeAtom: "Initialize interval", lpDeposit: "Deposit tUSDC", lpWithdrawFunding: "Withdraw funding",
  lpExit: "Withdraw residual", split: "Split", merge: "Merge", wrap: "Wrap", unwrap: "Unwrap",
  redeem: "Redeem winnings", openGroup: "Open market", cancelGroup: "Cancel market",
  freeze: "Freeze market", initializeWrapper: "Initialize wrapper", activateWrapper: "Activate wrapper",
  initializeWrapperEscrow: "Initialize escrow", resolve: "Resolve market", buy: "Buy", sell: "Sell",
};

export function pendingActionName(action: string) {
  const kind = action.split(" ", 1)[0];
  return Object.hasOwn(actionNames, kind) ? actionNames[kind as Action["kind"]] : "Transaction";
}
