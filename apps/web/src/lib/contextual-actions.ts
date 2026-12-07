import type { Action, Group, Status, Wrapper } from "../protocol";

type Kind = Action["kind"];
type Context = {
  configured?: boolean; localDeployment?: boolean; phase?: Status; beforeExpiry?: boolean;
  market?: Pick<Group, "status" | "inventory" | "winner">;
  wrapper?: Wrapper | null;
};

const marketActions = {
  Funding: ["initializeAtom", "lpDeposit", "lpWithdrawFunding", "openGroup"],
  Open: ["buy", "sell", "split", "merge"],
  Frozen: ["resolve"],
  Resolved: ["redeem", "lpExit"],
  Canceled: ["lpExit"],
} as const satisfies Record<Status, readonly Kind[]>;

export function contextualActions({ configured, localDeployment, phase, beforeExpiry, market, wrapper }: Context) {
  const actions: Kind[] = configured ? ["faucet", "initializeGroup"] : localDeployment && configured === false ? ["initializeConfig"] : [];
  if (phase && (phase !== "Funding" || beforeExpiry !== false)) actions.push(...marketActions[phase]);
  if (phase === "Funding") actions.push("cancelGroup");
  if (phase === "Frozen" && market?.status === "Open") actions.push("freeze");
  if (phase === "Open") {
    if (wrapper === null) actions.push("initializeWrapper");
    else if (wrapper?.active) actions.push("wrap");
    else if (wrapper) actions.push("initializeWrapperEscrow", "activateWrapper");
  }
  if (wrapper?.active && (phase === "Open" || phase === "Frozen" || phase === "Resolved")) actions.push("unwrap");
  const inventory = market?.inventory;
  const availableAmounts = {
    collateral: inventory?.collateral ?? null,
    atoms: inventory?.atoms ?? null,
    shares: inventory?.shares ?? null,
    winner: market?.winner == null ? null : inventory?.atoms[market.winner] ?? null,
    wrapper: wrapper?.balance ?? null,
  };
  return { actions, availableAmounts };
}

export function bindContextualAction<Result>(submit: (input: {
  action: Action; group?: Group; wrapperMask?: number;
}) => Result, group?: Group) {
  return (action: Action, wrapperMask?: number, snapshot = group) => submit({ action, group: snapshot, wrapperMask });
}
