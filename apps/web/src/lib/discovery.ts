import type { GroupSummary } from "../protocol";
import { statusAt } from "../units.ts";

export function isDiscoveryMarket(group: Pick<GroupSummary, "label" | "status" | "expiry">, clock: bigint | null) {
  return clock !== null && statusAt(group, clock) === "Open" &&
    /^(BTC|ETH|SOL)\/USD(?: SCN)?$/i.test(group.label);
}
