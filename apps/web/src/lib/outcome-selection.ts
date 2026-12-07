import { allMask, maskIndices } from "@sors/sdk";
import type { Group, Protocol, Side } from "../protocol";
import { intervalLabel } from "../units.ts";

type OutcomeSelection = {
  selectedAtoms: ReadonlySet<number>;
  direction: Side;
};

type SelectionAction =
  | { type: "toggle" | "remove"; atom: number }
  | { type: "select-only"; atom: number; direction: Side }
  | { type: "direction"; direction: Side };

export function initialOutcomeSelection(atomCount: number, initialAtom: number | null, initialMask?: number): OutcomeSelection {
  if (initialMask !== undefined && Number.isInteger(initialMask) && initialMask > 0 && initialMask < allMask(atomCount)) {
    const selected = maskIndices(initialMask, atomCount);
    if (selected.length >= 2) return { selectedAtoms: new Set(selected), direction: "buy" };
  }
  if (initialAtom === null) return { selectedAtoms: new Set(), direction: "buy" };
  const atom = Number.isInteger(initialAtom) && initialAtom >= 0 && initialAtom < atomCount ? initialAtom : 0;
  return { selectedAtoms: new Set([atom]), direction: "buy" };
}

export function outcomeSelectionReducer(state: OutcomeSelection, action: SelectionAction): OutcomeSelection {
  switch (action.type) {
    case "direction":
      return { ...state, direction: action.direction };
    case "select-only":
      return { selectedAtoms: new Set([action.atom]), direction: action.direction };
    case "toggle":
    case "remove": {
      const selectedAtoms = new Set(state.selectedAtoms);
      if (action.type === "remove" || selectedAtoms.has(action.atom)) selectedAtoms.delete(action.atom);
      else selectedAtoms.add(action.atom);
      return { ...state, selectedAtoms };
    }
  }
}

export function outcomeMask(selectedAtoms: ReadonlySet<number>): number {
  let mask = 0;
  for (const atom of selectedAtoms) mask |= 1 << atom;
  return mask;
}

export function selectedMarginalPrice(protocol: Pick<Protocol, "maskPrice">, group: Group, mask: number, open: boolean) {
  return open && mask !== 0 ? protocol.maskPrice(group, mask) : null;
}

export function selectedIntervalRanges(strikes: readonly bigint[], mask: number) {
  const ranges: { lower: bigint | null; upper: bigint | null }[] = [];
  let last = -2;
  for (const atom of maskIndices(mask, strikes.length + 1)) {
    const upper = strikes[atom] ?? null;
    if (last + 1 === atom) ranges[ranges.length - 1].upper = upper;
    else ranges.push({ lower: strikes[atom - 1] ?? null, upper });
    last = atom;
  }
  return ranges;
}

export function selectedIntervalDescription(strikes: readonly bigint[], mask: number, label: string) {
  return selectedIntervalRanges(strikes, mask).map(({ lower, upper }) => intervalLabel(lower, upper, label)).join(" or ");
}
