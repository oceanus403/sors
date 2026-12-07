import { useMemo, useRef, useState } from "react";
import type { Cluster } from "../../network";
import { connectCluster, verifyCluster } from "../network-guard";
import { createRpcTransports } from "../read-transport";
import { useRead } from "./use-read";

type ConnectionState = Awaited<ReturnType<typeof connectCluster>>;

export function useNetworkGuard(cluster: Cluster, revision: number) {
  const established = useRef<{ cluster: Cluster; value: ConnectionState } | null>(null);
  const [backoff, setBackoff] = useState<{ cluster: Cluster; updatedAt: number | null } | null>(null);
  const transports = useMemo(() => createRpcTransports({
    spacing: cluster.endpoint.replace(/\/$/, "") === "https://api.devnet.solana.com" ? 350 : 0,
    initialBurst: 3,
    onBackoff: (updatedAt) => setBackoff({ cluster, updatedAt }),
    onRecovery: () => setBackoff((current) => current?.cluster === cluster ? null : current),
  }), [cluster]);
  const snapshot = useRead<{ connection?: ConnectionState; error: string }>(cluster, "genesis", revision, async () => {
    try {
      const current = established.current;
      const value = current?.cluster === cluster ? current.value : await connectCluster(cluster, transports.read, transports.transaction);
      if (current?.cluster === cluster) await verifyCluster(value.readConnection, cluster);
      established.current = { cluster, value };
      return { connection: value, error: "" };
    } catch (error) {
      if (error instanceof Error && error.message !== "Unable to verify the RPC network.") {
        established.current = null;
        return { error: error.message };
      }
      throw error;
    }
  }, 30_000);
  return {
    connection: snapshot?.data?.connection, error: snapshot?.data?.error,
    guardBroadcast: transports.guardBroadcast,
    verified: Boolean(snapshot?.data?.connection) && !snapshot?.stale,
    stale: snapshot?.stale, updatedAt: snapshot?.updatedAt,
    backoff: backoff?.cluster === cluster ? backoff : null,
  };
}
