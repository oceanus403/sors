import assert from "node:assert/strict";
import { test } from "node:test";
import { BN, BorshCoder } from "@anchor-lang/core";
import { AccountLayout, AccountState, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { Keypair, PublicKey } from "@solana/web3.js";
import { deriveAta, getSorsIdl, SorsAddresses, SORS_PROGRAM_ID } from "@sors/sdk";
import { readPortfolio } from "../src/lib/portfolio.ts";

test("only the spendable winning ATA balance is redeemable; other claims remain held", async () => {
  const owner = Keypair.generate().publicKey;
  const addresses = new SorsAddresses();
  const group = addresses.group(owner, 1n);
  const zero = new BN(0);
  const coder = new BorshCoder(getSorsIdl());
  const data = await coder.accounts.encode("Group", {
    version: 1, bump: group.bump, status: { Resolved: {} }, n: 2, fee_bps: 20, depth: 0,
    atom_init_mask: 3, lp_mint_bump: addresses.lpMint(group.address).bump, atom_mint_bumps: Array(8).fill(0),
    asset_label_len: 3, asset_label: [83, 79, 76, ...Array(9).fill(0)], creator: owner, group_id: new BN(1),
    expiry: new BN(10), strikes: [new BN(100), ...Array(6).fill(zero)], b: new BN(4_000_000),
    root: Array(32).fill(0), leaf_index: 0, q: Array(8).fill(zero), l: Array(8).fill(zero),
    winner: 0, terminal_price: new BN(50),
  });
  const winning = addresses.atomMint(group.address, 0).address;
  const losing = addresses.atomMint(group.address, 1).address;
  function token(pubkey: PublicKey, mint: PublicKey, amount: bigint, state = AccountState.Initialized) {
    const data = Buffer.alloc(AccountLayout.span);
    AccountLayout.encode({
      mint, owner, amount, state, delegateOption: 0, delegate: PublicKey.default,
      isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default,
    }, data);
    return { pubkey, account: { data, owner: TOKEN_PROGRAM_ID, executable: false, lamports: 1 } };
  }
  const ata = deriveAta(owner, winning);
  const other = token(Keypair.generate().publicKey, winning, 7n);
  for (const [ataToken, redeemableAmount] of [
    [token(ata, winning, 3n), 3n], [token(ata, winning, 3n, AccountState.Frozen), 0n], [null, 0n],
  ] as const) {
    const result = await readPortfolio({
      getProgramAccounts: (async (_program: PublicKey, config: { filters: { memcmp: { bytes: string } }[] }) =>
        config.filters[0].memcmp.bytes === data.subarray(0, 8).toString("base64")
          ? [{ pubkey: group.address, account: { data, owner: SORS_PROGRAM_ID, executable: false, lamports: 1 } }]
          : []) as unknown as Parameters<typeof readPortfolio>[0]["getProgramAccounts"],
      getTokenAccountsByOwner: async () => ({ context: { slot: 45 }, value: [
        other, ...(ataToken ? [ataToken] : []), token(deriveAta(owner, losing), losing, 8n),
      ] }),
    }, SORS_PROGRAM_ID, owner);
    assert.deepEqual(result.positions, [
      { kind: "atom", group: group.address, index: 0, winning: true, mint: winning.toBase58(), amount: ataToken ? 10n : 7n, redeemableAmount },
      { kind: "atom", group: group.address, index: 1, winning: false, mint: losing.toBase58(), amount: 8n, redeemableAmount: 0n },
    ]);
  }
});
