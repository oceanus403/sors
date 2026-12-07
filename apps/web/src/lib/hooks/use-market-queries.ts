import { PublicKey } from "@solana/web3.js";
import type { Group, Protocol } from "../../protocol";
import { GroupUnavailable } from "../errors";
import { useRead } from "./use-read";

export function useMarketQueries(protocol: Protocol | null, selected: PublicKey | null, walletKey: string, revision: number) {
  const timestamp = useRead(protocol, "clock", revision, () => protocol!.clock(), 15_000);
  const config = useRead(protocol && walletKey ? protocol : null, "market-config", revision, () => protocol!.hasConfig());
  const collateral = useRead(protocol && walletKey && config?.data ? protocol : null,
    `collateral:${walletKey}`, revision, () => protocol!.getCollateral(new PublicKey(walletKey)));
  const market = useRead(selected ? protocol : null, `group:${selected?.toBase58()}:${walletKey}`, revision,
    () => protocol!.getGroup(selected!, walletKey ? new PublicKey(walletKey) : null).catch((error) => {
      if (error instanceof GroupUnavailable) return { unavailable: error.message };
      throw error;
    }));
  return {
    clock: timestamp?.data ?? null,
    configured: config?.stale ? undefined : config?.data, collateral: collateral?.data ?? null,
    detail: market?.data && !("unavailable" in market.data) ? { group: market.data, walletKey, revision: market.revision } : null,
    clockRead: timestamp, collateralRead: collateral, detailRead: market,
  };
}

export function useWrapperQuery(group: Group, mask: number, protocol: Protocol, wallet: PublicKey | null, revision: number) {
  return useRead(protocol, `wrapper:${group.address.toBase58()}:${mask}:${wallet?.toBase58() ?? ""}`, revision,
    () => protocol.getWrapper(group, mask, wallet));
}
