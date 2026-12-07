import { validateTradeMask, maskIndices } from "@sors/sdk";
import { useState } from "react";
import type { Group, Protocol, Side } from "../../protocol";
import { statusAt } from "../../units.ts";
import { buyCollateralStatus, previewTrade } from "../queries.ts";

export type TradeDraft = { side: Side; mask: number; quantity: string; slippage: string };

export function quoteDraft(group: Group, protocol: Pick<Protocol, "quote">, clock: bigint | null, draft: TradeDraft) {
  if (clock === null || statusAt(group, clock) !== "Open") return null;
  try {
    validateTradeMask(draft.mask, group.q.length);
    const preview = previewTrade(protocol, group, draft.side, draft.mask, draft.quantity, draft.slippage);
    if (preview.quantity <= 0n) return null;
    const inventory = group.inventory;
    const ready = inventory !== null && (draft.side === "buy"
      ? buyCollateralStatus(inventory.collateral, preview.quote) !== "insufficient"
      : maskIndices(draft.mask, group.q.length).every((index) => (inventory.atoms[index] ?? 0n) >= preview.quantity));
    return { ...preview, side: draft.side, ready, payoff: group.q.map((_, i) => draft.mask & (1 << i) ? preview.quantity : 0n) };
  } catch { return null; }
}

export function useTradeDraft(group: Group, protocol: Pick<Protocol, "quote">, clock: bigint | null, wallet: string | null, network: string) {
  const key = JSON.stringify([network, wallet, group.address.toBase58()]);
  const [stored, setDraft] = useState<{ key: string; value: TradeDraft } | null>(null);
  const draft = stored?.key === key ? stored.value : { side: "buy", mask: 1, quantity: "", slippage: "1%" } as const;
  const quote = quoteDraft(group, protocol, clock, draft);
  const [review, setReview] = useState<{ key: string; group: Group; draft: TradeDraft } | null>(null);
  return {
    draft, quote,
    setDraft: (value: TradeDraft) => { setReview(null); setDraft({ key, value }); },
    review: () => { if (quote?.ready) setReview({ key, group, draft }); },
    reviewed: quote?.ready && review?.key === key && review.group === group && review.draft === draft ? quote : null,
  };
}
