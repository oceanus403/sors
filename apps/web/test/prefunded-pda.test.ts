import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, SystemProgram, type Connection } from "@solana/web3.js";
import { connectProtocol } from "../src/sdk.ts";
import type { Group } from "../src/protocol";

test("creation reads treat only missing and empty system-owned PDAs as uninitialized", async () => {
  const address = Keypair.generate().publicKey;
  const placeholder = { owner: SystemProgram.programId, data: Buffer.alloc(0), executable: false, lamports: 1, rentEpoch: 0 };
  let account = placeholder;
  const protocol = connectProtocol({ getAccountInfo: async () => account } as unknown as Connection);
  const group = { address } as Group;
  assert.equal(await protocol.hasConfig(), false);
  assert.equal(await protocol.hasGroup(address), false);
  assert.equal(await protocol.getWrapper(group, 3, null), null);
  account = { ...placeholder, data: Buffer.from([1]) };
  await assert.rejects(protocol.hasGroup(address), /Invalid account owner/);
  await assert.rejects(protocol.getWrapper(group, 3, null), /Invalid account owner/);
  account = { ...placeholder, owner: address };
  await assert.rejects(protocol.getWrapper(group, 3, null), /Invalid account owner/);
});
