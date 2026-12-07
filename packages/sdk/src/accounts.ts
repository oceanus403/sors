import type { AccountInfo, PublicKey } from "@solana/web3.js";
import { Buffer } from "buffer";
import { SorsAddresses } from "./addresses.ts";
import { decodeFields, SORS_PROGRAM_ID } from "./bindings.ts";
import type { AccountFields, AccountName } from "./bindings.ts";

export type Config = AccountFields<"Config">;
export type Group = AccountFields<"Group">;
export type GroupStatus = Group["status"];
export type Wrapper = AccountFields<"Wrapper">;

export function decodeConfig(data: Uint8Array): Config { return decodeFields("Config", Buffer.from(data)); }
export function decodeGroup(data: Uint8Array): Group { return decodeFields("Group", Buffer.from(data)); }
export function decodeWrapper(data: Uint8Array): Wrapper { return decodeFields("Wrapper", Buffer.from(data)); }

export type LocatedAccount<T> = { readonly address: PublicKey; readonly state: T };
export type LocatedGroup = LocatedAccount<Group>;

export function decodeSorsAccount<Name extends AccountName>(
  name: Name, address: PublicKey, info: AccountInfo<Uint8Array>, programId?: PublicKey,
): LocatedAccount<AccountFields<Name>>;
export function decodeSorsAccount(
  name: AccountName, address: PublicKey, info: AccountInfo<Uint8Array>, programId = SORS_PROGRAM_ID,
): LocatedAccount<AccountFields<AccountName>> {
  if (!info.owner.equals(programId) || info.executable) throw new Error("Invalid account owner");
  const state = decodeFields(name, Buffer.from(info.data));
  const addresses = new SorsAddresses(programId);
  if (state.version !== 1) throw new Error("Unsupported account version");
  let expected;
  if ("test_mint" in state) {
    const mint = addresses.testMint();
    if (!state.test_mint.equals(mint.address) || state.test_mint_bump !== mint.bump) {
      throw new Error("Invalid test mint PDA");
    }
    expected = addresses.config();
  } else if ("creator" in state) {
    expected = addresses.group(state.creator, state.group_id);
  } else {
    expected = addresses.wrapper(state.group, state.mask);
  }
  if (!address.equals(expected.address) || state.bump !== expected.bump) throw new Error("Invalid account PDA");
  return { address, state };
}
