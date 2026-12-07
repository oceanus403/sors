import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, type Connection, type PublicKey } from "@solana/web3.js";
import { SorsAddresses } from "@sors/sdk";
import type { Group } from "../src/protocol";
import { connectProtocol } from "../src/sdk.ts";

const wallet = Keypair.generate().publicKey;
const addresses = new SorsAddresses();
const address = addresses.group(wallet, 1n).address;
const groupWith = (n: number) => ({
  address, b: 1_000_000n, q: Array<bigint>(n).fill(0n), l: Array<bigint>(n).fill(0n),
  source: { address, state: { n, q: Array<bigint>(n).fill(0n), l: Array<bigint>(n).fill(0n), b: 1_000_000n, fee_bps: 20 } },
}) as unknown as Group;
const split = { kind: "split", amount: 5_000_000n } as const;

const protocol = connectProtocol({
  getMultipleAccountsInfo: async (keys: PublicKey[]) => keys.map(() => null),
} as unknown as Connection);

test("a resolved market with no LP supply explains why there is no residual estimate", () => {
  assert.throws(() => protocol.lpEstimate({ ...groupWith(3), status: "Resolved", lpSupply: 0n }, 1n),
    /No liquidity shares remain/);
});

test("combines multiple missing destination ATAs and split in one packet when they fit", async () => {
  const plan = await protocol.build({ wallet, group: groupWith(4), action: split });
  assert.equal(plan.setup, undefined);
  assert.equal(plan.instructions.length, 5);
  assert(plan.instructions[4].programId.equals(addresses.programId));
});

test("keeps all eight destination ATAs atomic with a full-set split", async () => {
  const plan = await protocol.build({ wallet, group: groupWith(8), action: split });
  assert.equal(plan.setup, undefined);
  assert.equal(plan.instructions.length, 9);
});

test("keeps all seven destination ATAs atomic with the widest valid buy", async () => {
  const group = groupWith(8);
  const action = { kind: "buy", mask: 127, amount: 1_000_000n, slippage: 100n } as const;
  const plan = await protocol.build({ wallet, group, action });
  assert.equal(plan.setup, undefined);
  assert.equal(plan.instructions.length, 8);
});
