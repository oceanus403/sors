import { PublicKey } from "@solana/web3.js";
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import type { Cluster } from "../network";
import { connectProtocol } from "../sdk";
import { useMarketQueries } from "./hooks/use-market-queries";
import { useNetworkGuard } from "./hooks/use-network-guard";
import { useSubmission } from "./hooks/use-submission";
import { useSolanaWallet } from "./hooks/use-wallet";

function useWorkspaceState(cluster: Cluster, address: string | null, onRefresh: () => void) {
  const session = useSolanaWallet(cluster.name);
  const walletKey = session.address ?? "";
  const wallet = useMemo(() => walletKey ? new PublicKey(walletKey) : null, [walletKey]);
  const selected = useMemo(() => {
    if (!address) return null;
    try { return new PublicKey(address); } catch { return null; }
  }, [address]);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => {
    setRevision((value) => value + 1);
    onRefresh();
  }, [onRefresh]);
  const network = useNetworkGuard(cluster, revision);
  const connection = network?.connection;
  const protocol = useMemo(() => connection ? connectProtocol(connection.readConnection, connection.programId, true) : null, [connection]);
  const submissionProtocol = useMemo(() => connection ? connectProtocol(connection.connection, connection.programId) : null, [connection]);
  const queries = useMarketQueries(protocol, selected, walletKey, revision);
  const submission = useSubmission(cluster, network.verified ? connection?.connection : undefined, submissionProtocol,
    wallet, session.sign, session.sessionGeneration, refresh, network.guardBroadcast);
  return { cluster, session, wallet, walletKey, selected, revision, network, protocol, ...queries, ...submission };
}

const WorkspaceContext = createContext<ReturnType<typeof useWorkspaceState> | null>(null);

export function WorkspaceProvider({ cluster, market, onRefresh, children }: {
  cluster: Cluster; market: string | null; onRefresh: () => void; children: ReactNode;
}) {
  return <WorkspaceContext.Provider value={useWorkspaceState(cluster, market, onRefresh)}>{children}</WorkspaceContext.Provider>;
}

export function useWorkspace() {
  const state = useContext(WorkspaceContext);
  if (!state) throw new Error("WorkspaceProvider is missing");
  return state;
}
