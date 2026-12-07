import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Keypair, PublicKey, SystemProgram, VersionedTransaction } from "@solana/web3.js";
import { verifyNetwork } from "@sors/sdk";
import { readKeypair } from "../../scripts/lib/keypair.mts";
import { transactionRunner } from "../../scripts/lib/transactions.mts";

test("demo checks genesis before each signing batch", async () => {
  const payer = Keypair.generate();
  const expectedGenesisHash = payer.publicKey.toBase58();
  let genesis = expectedGenesisHash;
  const calls: string[] = [];
  const rpc = {
    async getGenesisHash() {
      calls.push("genesis");
      return genesis;
    },
    async getLatestBlockhash() {
      calls.push("blockhash");
      return { blockhash: PublicKey.default.toBase58(), lastValidBlockHeight: 42 };
    },
    async sendRawTransaction(wire: Uint8Array) {
      calls.push("send");
      assert.ok(VersionedTransaction.deserialize(wire).signatures[0].some(byte => byte !== 0));
      return "fixture-signature";
    },
    async simulateTransaction(): Promise<never> {
      assert.fail("measurement is disabled");
    },
    async getTransaction() {
      return { meta: { err: null, computeUnitsConsumed: 100 } };
    },
  };
  const { send } = transactionRunner(rpc as Parameters<typeof transactionRunner>[0], payer, false,
    () => verifyNetwork({ network: "localnet", expectedGenesisHash }, rpc));
  const instruction = SystemProgram.transfer({
    fromPubkey: payer.publicKey, toPubkey: PublicKey.default, lamports: 1,
  });
  await send(null, "first", instruction);
  genesis = PublicKey.default.toBase58();
  await assert.rejects(send(null, "second", instruction), /RPC genesis hash does not match/);
  assert.deepEqual(calls, ["genesis", "blockhash", "send", "genesis"]);
});

test("program-keypair check refuses files accessible to other users", { skip: process.platform === "win32" }, t => {
  const directory = mkdtempSync(join(tmpdir(), "sors-key-mode-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "keypair.json");
  writeFileSync(file, "not key material", { mode: 0o600 });
  for (const mode of [0o640, 0o604]) {
    chmodSync(file, mode);
    const result = spawnSync("scripts/lib/program-id", [file], { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Keypair file must be accessible only to its owner/);
  }
  chmodSync(file, 0o600);
  const result = spawnSync("scripts/lib/program-id", [file], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stderr, /Keypair file must be accessible only to its owner/);
});

test("invalid keypair file errors do not echo file content", { skip: process.platform === "win32" }, t => {
  const directory = mkdtempSync(join(tmpdir(), "sors-key-content-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const [name, content] of [["text", "SECRET-MARKER-1 not json"], ["short", "[1,2,3]"], ["range", JSON.stringify(Array(64).fill(256))]]) {
    const path = join(directory, name);
    writeFileSync(path, content);
    chmodSync(path, 0o600);
    assert.throws(() => readKeypair(path), (error: Error) =>
      error.message === "Keypair file is not a valid Solana keypair" && !error.message.includes(content));
  }
  const valid = join(directory, "valid");
  const keypair = Keypair.generate();
  writeFileSync(valid, JSON.stringify(Array.from(keypair.secretKey)));
  chmodSync(valid, 0o600);
  chmodSync(valid, 0o640);
  assert.throws(() => readKeypair(valid), /chmod 600/);
  chmodSync(valid, 0o600);
  assert.equal(readKeypair(valid).publicKey.toBase58(), keypair.publicKey.toBase58());
});
