import type { Group, Status } from "../protocol";
import { format, intervals } from "../units.ts";

export function marketRiskRows(group: Pick<Group, "label" | "strikes" | "l" | "liability" | "reserve" | "free">,
  phase: Status): [string, string][] {
  const collateral = (value: bigint) => format(value) + " tUSDC";
  return [
    ...intervals(group.strikes, group.label).map((range, index): [string, string] => [range, collateral(group.l[index])]),
    ["Max liability", collateral(group.liability)],
    ["Max AMM loss", collateral(group.reserve)],
    ["Free collateral", collateral(group.free)],
    ...(phase === "Open" || phase === "Frozen" ? [["LP capital", "Locked"] satisfies [string, string]] : []),
  ];
}
