import { SystemProgram } from "@solana/web3.js";
import type { AccountInfo } from "@solana/web3.js";

export function isSystemPlaceholder(info: AccountInfo<Uint8Array>): boolean {
  return info.owner.equals(SystemProgram.programId) && !info.executable && info.data.length === 0;
}
