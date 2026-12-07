import type { StoredReceipt } from "./receipt-store";
import { initialOutcomeSelection, outcomeSelectionReducer } from "./outcome-selection.ts";
import type { Side } from "../protocol";

export type OrderSheet =
  | { phase: "closed" | "editing" | "review" }
  | { phase: "submitting" | "receipt"; id: number };

type Event =
  | { type: "edit" | "review" | "close" }
  | { type: "submit" | "settle"; id: number };

export const initialOrderSheet: OrderSheet = { phase: "closed" };

export function orderSheetReducer(state: OrderSheet, event: Event): OrderSheet {
  switch (event.type) {
    case "edit": return state.phase === "submitting" ? state : { phase: "editing" };
    case "review": return state.phase === "editing" ? { phase: "review" } : state;
    case "submit": return state.phase === "review" ? { phase: "submitting", id: event.id } : state;
    case "settle": return state.phase === "submitting" && state.id === event.id ? { phase: "receipt", id: event.id } : state;
    case "close": return state.phase === "submitting" ? state : initialOrderSheet;
  }
}

export function orderSheetWithReceipt(state: OrderSheet, receipt: StoredReceipt | undefined, locked: boolean): OrderSheet {
  if (state.phase !== "submitting") return state;
  if (receipt?.id === state.id && (!locked || receipt.checkStatus || receipt.acknowledge)) {
    return { phase: "receipt", id: state.id };
  }
  return state;
}

export type TradeEntry = { atom: number; direction: Side };

type MarketOrder = { selection: ReturnType<typeof initialOutcomeSelection>; sheet: OrderSheet };
type MarketOrderEvent =
  | { type: "trade"; entry: TradeEntry }
  | { type: "selection"; action: Parameters<typeof outcomeSelectionReducer>[1] }
  | { type: "sheet"; event: Event };

export function initialMarketOrder(atomCount: number, mask?: number, entry?: TradeEntry): MarketOrder {
  const state = { selection: initialOutcomeSelection(atomCount, null, mask), sheet: initialOrderSheet };
  return entry && Number.isInteger(entry.atom) && entry.atom >= 0 && entry.atom < atomCount
    ? marketOrderReducer(state, { type: "trade", entry }) : state;
}

export function marketOrderReducer(state: MarketOrder, action: MarketOrderEvent): MarketOrder {
  switch (action.type) {
    case "trade":
      if (state.sheet.phase === "submitting") return state;
      return {
        selection: outcomeSelectionReducer(state.selection, { type: "select-only", ...action.entry }),
        sheet: orderSheetReducer(state.sheet, { type: "edit" }),
      };
    case "selection": return { ...state, selection: outcomeSelectionReducer(state.selection, action.action) };
    case "sheet": return { ...state, sheet: orderSheetReducer(state.sheet, action.event) };
  }
}
