import assert from "node:assert/strict";
import test from "node:test";
import { PublicKey } from "@solana/web3.js";
import type { LocatedGroup } from "../src/index.ts";

test("SDK import supports Anchor and SPL builders without a pre-existing global Buffer", async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "Buffer");
  assert.ok(original);
  assert.ok(Reflect.deleteProperty(globalThis, "Buffer"));
  try {
    const { SorsInstructions, buildCreateUserAta } = await import("../src/index.ts");
    const user = new PublicKey(new Uint8Array(32).fill(42));
    const instructions = new SorsInstructions();
    const { address, bump } = instructions.addresses.group(user, 1n);
    const group: LocatedGroup = {
      address,
      state: {
        version: 1, bump, status: "Open", n: 2, b: 1_000_000n, fee_bps: 0,
        creator: user, group_id: 1n, expiry: 1n, strikes: [1n, ...Array<bigint>(6).fill(0n)],
        q: Array<bigint>(8).fill(0n), l: Array<bigint>(8).fill(0n), winner: null, terminal_price: null,
        depth: 0, leaf_index: 0, root: new Uint8Array(32), asset_label_len: 1,
        asset_label: [65, ...Array<number>(11).fill(0)], atom_init_mask: 3,
        lp_mint_bump: instructions.addresses.lpMint(address).bump,
        atom_mint_bumps: [0, 1].map(i => instructions.addresses.atomMint(address, i).bump),
      },
    };
    const buy = instructions.buildBuy(group, user, 1, 100_000n);
    assert.equal(buy.data.readBigUInt64LE(18), 52_500n);
    const ata = buildCreateUserAta(user, user, instructions.addresses.testMint().address);
    assert.deepEqual([...ata.data], [1]);
  } finally {
    Object.defineProperty(globalThis, "Buffer", original);
  }
});
