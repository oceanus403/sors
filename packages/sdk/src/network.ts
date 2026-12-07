import { Connection, PublicKey, Transaction } from "@solana/web3.js";
import type { Commitment, TransactionInstruction } from "@solana/web3.js";
import { SORS_PROGRAM_ID } from "./bindings.ts";

export const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const PUBLIC_GENESIS_HASHES = new Set([
  DEVNET_GENESIS_HASH,
  "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
  "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY",
]);

type NetworkIdentity =
  | { readonly network: "localnet"; readonly expectedGenesisHash: string }
  | { readonly network: "devnet" };

export type NetworkConfig = NetworkIdentity & {
  readonly rpcUrl?: string;
  readonly programId?: PublicKey;
  readonly commitment?: Commitment;
};

function expectedGenesis(config: NetworkIdentity): string {
  if (config.network === "devnet") return DEVNET_GENESIS_HASH;
  if (config.network !== "localnet") throw new Error("Unsupported Sors network");
  const hash = config.expectedGenesisHash;
  if (typeof hash !== "string" || !hash.trim() || PUBLIC_GENESIS_HASHES.has(hash)) {
    throw new Error("Localnet requires an expected local genesis hash");
  }
  return hash;
}

export function resolveNetwork(config: NetworkConfig) {
  let url: URL;
  switch (config.network) {
    case "localnet":
      url = new URL(config.rpcUrl ?? "http://127.0.0.1:8899");
      if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
          !["http:", "https:"].includes(url.protocol)) {
        throw new Error("Localnet requires a loopback HTTP(S) RPC URL");
      }
      break;
    case "devnet":
      url = new URL(config.rpcUrl ?? "https://api.devnet.solana.com");
      if (url.protocol !== "https:") throw new Error("Devnet requires an HTTPS RPC URL");
      break;
    default: throw new Error("Unsupported Sors network");
  }
  expectedGenesis(config);
  return {
    ...config,
    rpcUrl: url.href,
    programId: config.programId ?? SORS_PROGRAM_ID,
    commitment: config.commitment ?? "confirmed",
  } as const;
}

export async function verifyNetwork(config: NetworkIdentity, rpc: Pick<Connection, "getGenesisHash">): Promise<void> {
  const expected = expectedGenesis(config);
  if (await rpc.getGenesisHash() !== expected) {
    throw new Error("RPC genesis hash does not match the configured Sors network");
  }
}

export async function connectSors(config: NetworkConfig) {
  const network = resolveNetwork(config);
  const connection = new Connection(network.rpcUrl, network.commitment);
  await verifyNetwork(network, connection);
  return {
    connection,
    programId: network.programId,
    async prepareTransaction(feePayer: PublicKey, instructions: readonly TransactionInstruction[]) {
      await verifyNetwork(network, connection);
      const latest = await connection.getLatestBlockhash(network.commitment);
      return buildTransaction(feePayer, latest, instructions);
    },
  };
}

export function buildTransaction(
  feePayer: PublicKey,
  lifetime: { blockhash: string; lastValidBlockHeight: number },
  instructions: readonly TransactionInstruction[],
): Transaction {
  return new Transaction({ feePayer, ...lifetime }).add(...instructions);
}
