import { Keypair } from "@solana/web3.js";
import { readKeypairBytes } from "./keypair-file.mts";

export function readKeypair(path: string): Keypair {
  const bytes = readKeypairBytes(path);
  try {
    return Keypair.fromSecretKey(bytes);
  } catch {
    throw new Error("Keypair file is not a valid Solana keypair");
  }
}
