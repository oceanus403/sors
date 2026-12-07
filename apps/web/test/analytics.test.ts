import assert from "node:assert/strict";
import { test } from "node:test";
import { BN, BorshCoder } from "@anchor-lang/core";
import { AccountLayout, AccountState, MintLayout, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { PublicKey, SYSVAR_CLOCK_PUBKEY, type Connection } from "@solana/web3.js";
import { getSorsIdl, SorsAddresses, SORS_PROGRAM_ID } from "@sors/sdk";
import { readAnalytics } from "../src/lib/analytics.ts";
import { connectProtocol } from "../src/sdk.ts";

test("analytics shares concurrent scans and bounds RPC reads for N markets", async () => {
  const n = 103;
  const creator = SORS_PROGRAM_ID;
  const addresses = new SorsAddresses();
  const coder = new BorshCoder(getSorsIdl());
  const zeros = Array(8).fill(new BN(0));
  const account = (data: Buffer, owner = TOKEN_PROGRAM_ID) => ({ data, owner, lamports: 1, executable: false });
  const accounts = new Map<string, ReturnType<typeof account>>();
  const groups = await Promise.all(Array.from({ length: n }, async (_, index) => {
    const id = index + 1;
    const { address, bump } = addresses.group(creator, BigInt(id));
    const resolved = index % 2 === 0;
    const data = await coder.accounts.encode("Group", {
      version: 1, bump, status: resolved ? { Resolved: {} } : { Open: {} }, n: 2, fee_bps: 20, depth: 0,
      atom_init_mask: 3, lp_mint_bump: addresses.lpMint(address).bump, atom_mint_bumps: Array(8).fill(0),
      asset_label_len: 3, asset_label: [83, 79, 76, ...Array(9).fill(0)], creator, group_id: new BN(id),
      expiry: new BN(10), strikes: [new BN(100), ...zeros.slice(1, 7)], b: new BN(4_000_000),
      root: Array(32).fill(0), leaf_index: 0, q: zeros, l: [new BN(1), new BN(2), ...zeros.slice(2)],
      winner: resolved ? 0 : null, terminal_price: resolved ? new BN(50) : null,
    });
    const vault = Buffer.alloc(AccountLayout.span);
    AccountLayout.encode({
      mint: addresses.testMint().address, owner: address, amount: BigInt(id), state: AccountState.Initialized,
      delegateOption: 0, delegate: PublicKey.default, isNativeOption: 0, isNative: 0n, delegatedAmount: 0n,
      closeAuthorityOption: 0, closeAuthority: PublicKey.default,
    }, vault);
    accounts.set(addresses.vault(address).toBase58(), account(vault));
    if (resolved) {
      const mint = Buffer.alloc(MintLayout.span);
      MintLayout.encode({ mintAuthorityOption: 1, mintAuthority: address, supply: 3n, decimals: 6,
        isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default }, mint);
      accounts.set(addresses.atomMint(address, 0).address.toBase58(), account(mint));
    }
    return { pubkey: address, account: account(data, SORS_PROGRAM_ID) };
  }));
  const clock = Buffer.alloc(40);
  let singleReads = 0;
  let scans = 0;
  const batches: number[] = [];
  const protocol = connectProtocol({
    getAccountInfo: async (key: PublicKey) => { assert(key.equals(SYSVAR_CLOCK_PUBKEY)); singleReads++; return account(clock); },
    getProgramAccounts: async () => { scans++; return groups; },
    getMultipleAccountsInfo: async (keys: PublicKey[]) => {
      batches.push(keys.length);
      return keys.map((key) => accounts.get(key.toBase58()) ?? null);
    },
  } as unknown as Connection);
  const first = readAnalytics(protocol);
  assert.equal(readAnalytics(protocol), first);
  assert.deepEqual(await first, {
    counts: { Funding: 0, Open: 51, Frozen: 0, Resolved: 52, Canceled: 0 },
    vault: 5356n, reserve: 258n, sharedBacking: 102n, independentBacking: 153n,
  });
  assert.deepEqual({ scans, singleReads, batches }, { scans: 1, singleReads: 1, batches: [100, 55] });
  accounts.clear();
  assert.equal(await readAnalytics(protocol), null);
  assert.equal(scans, 2);
});
