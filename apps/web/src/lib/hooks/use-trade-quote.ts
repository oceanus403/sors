import { useEffect, useState } from "react";
import type { Group, Protocol, Side } from "../../protocol";
import { previewTrade } from "../queries";

export function useTradeQuote(group: Group, mask: number, side: Side, protocol: Protocol,
  quantity: string, slippage: string, valid: boolean) {
  const [active, setActive] = useState<{
    group: Group; protocol: Protocol; side: Side; mask: number; quantity: string; slippage: string;
    preview: ReturnType<typeof previewTrade> | null; error: string;
  } | null>(null);
  useEffect(() => {
    if (!valid) return;
    const timer = setTimeout(() => {
      const draft = { group, protocol, side, mask, quantity, slippage };
      try { setActive({ ...draft, preview: previewTrade(protocol, group, side, mask, quantity, slippage), error: "" }); }
      catch (failure) { setActive({ ...draft, preview: null, error: protocol.error(failure) }); }
    }, 120);
    return () => clearTimeout(timer);
  }, [group, mask, side, protocol, quantity, slippage, valid]);
  return valid && active?.group === group && active.protocol === protocol && active.side === side &&
    active.mask === mask && active.quantity === quantity && active.slippage === slippage ? active : null;
}
