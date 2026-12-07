import { PublicKey } from "@solana/web3.js";
import type { Wallet, WalletAccount } from "@wallet-standard/base";
import type { StandardConnectFeature, StandardDisconnectFeature, StandardEventsFeature } from "@wallet-standard/features";
import type { SolanaSignTransactionFeature } from "@solana/wallet-standard-features";
import type { Network } from "../network";
import { DisplayError, WalletRejected } from "./errors.ts";

export type SolanaWallet = Wallet & { features: StandardConnectFeature & StandardEventsFeature &
  SolanaSignTransactionFeature & Partial<StandardDisconnectFeature> };

export function supported(wallet: Wallet): wallet is SolanaWallet {
  const signing = wallet.features["solana:signTransaction"] as Partial<SolanaSignTransactionFeature["solana:signTransaction"]> | undefined;
  return "standard:connect" in wallet.features && "standard:events" in wallet.features &&
    Array.isArray(signing?.supportedTransactionVersions) && signing.supportedTransactionVersions.includes("legacy");
}

export function walletIcon(icon: unknown) {
  return typeof icon === "string" && icon.length <= 32_768 &&
    /^data:image\/(?:svg\+xml|webp|png|gif);base64,(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{4}|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{2}==)$/.test(icon)
    ? icon : undefined;
}

export function signingAccount(accounts: readonly WalletAccount[], chain: `solana:${Network}`) {
  return accounts.find((account) => {
    if (!account.chains.includes(chain) || !account.features.includes("solana:signTransaction")) return false;
    try {
      return new PublicKey(account.publicKey).toBase58() === account.address;
    } catch {
      return false;
    }
  });
}

export async function signWithWallet(wallet: SolanaWallet | null, account: WalletAccount | undefined,
  chain: `solana:${Network}`, transaction: Uint8Array): Promise<Uint8Array> {
  if (!wallet || !account) throw new DisplayError("Connect a wallet that supports signing on this network.");
  try {
    const [result] = await wallet.features["solana:signTransaction"].signTransaction({ account, chain, transaction });
    if (result) return result.signedTransaction;
  } catch (error) {
    if (error && typeof error === "object" &&
      (("code" in error && error.code === 4001) ||
        (error instanceof Error && /\b(?:rejected|declined|denied|cancelled|canceled)\b/i.test(error.message)))) {
      throw new WalletRejected("User rejected the transaction.");
    }
    throw new DisplayError("Wallet could not sign the transaction.");
  }
  throw new DisplayError("Wallet returned no signed transaction.");
}
