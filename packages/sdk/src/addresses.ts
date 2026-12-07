import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import { Buffer } from "buffer";
import { SORS_PROGRAM_ID } from "./bindings.ts";
import { U64_MAX, inRange, uint } from "./integers.ts";
import { MAX_ATOMS } from "./math.ts";

export interface DerivedAddress {
  readonly address: PublicKey;
  readonly bump: number;
}

export class SorsAddresses {
  readonly programId: PublicKey;

  constructor(programId: PublicKey = SORS_PROGRAM_ID) { this.programId = programId; }

  #pda(prefix: string, ...seeds: Uint8Array[]): DerivedAddress {
    const [address, bump] = PublicKey.findProgramAddressSync([Buffer.from(prefix, "ascii"), ...seeds], this.programId);
    return { address, bump };
  }

  config(): DerivedAddress { return this.#pda("config"); }
  testMint(): DerivedAddress { return this.#pda("test-mint"); }

  group(creator: PublicKey, groupId: bigint): DerivedAddress {
    if (!inRange(groupId, 0n, U64_MAX)) throw new RangeError("groupId");
    const seed = Buffer.alloc(8);
    seed.writeBigUInt64LE(groupId);
    return this.#pda("group", creator.toBytes(), seed);
  }

  lpMint(group: PublicKey): DerivedAddress {
    return this.#pda("lp-mint", group.toBytes());
  }

  atomMint(group: PublicKey, index: number): DerivedAddress {
    return this.#pda("atom-mint", group.toBytes(), Uint8Array.of(uint(index, MAX_ATOMS - 1, "index")));
  }

  #maskSeed(mask: number): Uint8Array {
    const seed = Buffer.alloc(2);
    seed.writeUInt16LE(uint(mask, 0xffff, "mask"));
    return seed;
  }

  wrapper(group: PublicKey, mask: number): DerivedAddress {
    return this.#pda("wrapper", group.toBytes(), this.#maskSeed(mask));
  }

  wrapperMint(group: PublicKey, mask: number): DerivedAddress {
    return this.#pda("wrap-mint", group.toBytes(), this.#maskSeed(mask));
  }

  vault(group: PublicKey): PublicKey { return deriveAta(group, this.testMint().address); }

  escrow(group: PublicKey, mask: number, index: number): PublicKey {
    return deriveAta(this.wrapper(group, mask).address, this.atomMint(group, index).address);
  }
}

export function deriveAta(owner: PublicKey, mint: PublicKey): PublicKey {
  return getAssociatedTokenAddressSync(mint, owner, true, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID);
}

export function buildCreateUserAta(payer: PublicKey, user: PublicKey, mint: PublicKey) {
  return createAssociatedTokenAccountIdempotentInstruction(
    payer, deriveAta(user, mint), user, mint, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
  );
}

export function deriveGroup(creator: PublicKey, groupId: bigint, programId = SORS_PROGRAM_ID): DerivedAddress {
  return new SorsAddresses(programId).group(creator, groupId);
}
