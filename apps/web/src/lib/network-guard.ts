import { connectSors, resolveNetwork, verifyNetwork } from "@sors/sdk";
import { PublicKey, type Connection } from "@solana/web3.js";
import type { Cluster } from "../network";
import { DisplayError } from "./errors.ts";

function configFor(cluster: Cluster) {
  if (cluster.name === "localnet" && !cluster.expectedGenesisHash.trim()) {
    throw new DisplayError("The expected Localnet genesis hash is unavailable.");
  }
  try {
    const fields = { rpcUrl: cluster.endpoint, programId: cluster.program ? new PublicKey(cluster.program) : undefined };
    return resolveNetwork(cluster.name === "localnet"
      ? { ...fields, network: cluster.name, expectedGenesisHash: cluster.expectedGenesisHash }
      : { ...fields, network: cluster.name });
  } catch {
    throw new DisplayError("The RPC URL, genesis hash or program address is invalid.");
  }
}

function verificationError(error: unknown): never {
  const mismatch = "RPC genesis hash does not match the configured Sors network";
  throw new DisplayError(error instanceof Error && error.message === mismatch
    ? mismatch : "Unable to verify the RPC network.");
}

export async function connectCluster(cluster: Cluster, readTransport?: typeof fetch, transactionTransport = readTransport) {
  const config = configFor(cluster);
  return connectSors(config, { readTransport, transactionTransport }).catch(verificationError);
}

export async function verifyCluster(connection: Pick<Connection, "getGenesisHash">, cluster: Cluster) {
  const config = configFor(cluster);
  await verifyNetwork(config, connection).catch(verificationError);
}
