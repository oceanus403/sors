import type { Group, Protocol, Quote, Side } from "../protocol";
import { amount, slippageBps } from "../units.ts";

export function previewTrade(protocol: Pick<Protocol, "quote">, group: Group, side: Side,
  mask: number, quantity: string, slippage: string) {
  const units = amount(quantity);
  const tolerance = slippageBps(slippage, side);
  return { group, mask, quote: protocol.quote(group, side, mask, units, tolerance), quantity: units, tolerance };
}

export function buyCollateralStatus(balance: bigint, quote: Pick<Quote, "cash" | "limit">) {
  if (balance < quote.cash) return "insufficient";
  return balance < quote.limit ? "below-limit" : "sufficient";
}
