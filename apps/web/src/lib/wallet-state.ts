import type { Connection, PublicKey } from "@solana/web3.js";
import type { Network } from "../network";
import { batchAccountReads } from "./account-reads.ts";
import { DisplayError } from "./errors.ts";

export function shortAddress(address: string) {
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
}

export function explorerUrl(network: Network, kind: "address" | "tx", id: string) {
  return network === "devnet" ? `https://explorer.solana.com/${kind}/${encodeURIComponent(id)}?cluster=devnet` : null;
}

export async function readWalletSol(connection: Pick<Connection, "getBalance"> | Pick<Connection, "getMultipleAccountsInfo">, wallet: PublicKey) {
  const lamports = "getMultipleAccountsInfo" in connection
    ? (await batchAccountReads(connection)([wallet]))[0]?.lamports ?? 0
    : await connection.getBalance(wallet, "confirmed");
  if (!Number.isSafeInteger(lamports) || lamports < 0) throw new DisplayError("Wallet SOL balance is unavailable.");
  return BigInt(lamports);
}
