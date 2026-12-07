import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { Connection, Keypair, PublicKey, sendAndConfirmTransaction, SystemProgram, Transaction } from "@solana/web3.js";
import { decodeSorsAccount, deriveAta, SorsAddresses, SORS_PROGRAM_ID } from "@sors/sdk";
import { readKeypairFile } from "../../scripts/lib/keypair-file.mts";

const [rpc, genesis, keypair] = process.argv.slice(2);
const command = "scripts/devnet/seed-markets";
const args = ["--localnet", "--expected-genesis-hash", genesis, "--rpc-url", rpc, "--keypair", keypair];
const signer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readKeypairFile(keypair))));
const payer = signer.publicKey;
const connection = new Connection(rpc, "confirmed");
const wrongGenesis = spawnSync(command, args.map(arg => arg === genesis ? PublicKey.default.toBase58() : arg), { encoding: "utf8" });
assert.notEqual(wrongGenesis.status, 0);
assert.match(wrongGenesis.stderr, /RPC genesis hash does not match/);
assert.equal(wrongGenesis.stdout, "");

const addresses = new SorsAddresses();
const groupId = createHash("sha256").update("sors/seed-markets/v1/btc-3").digest().readBigUInt64LE();
const prefundedGroup = addresses.group(payer, groupId).address;
const lp = addresses.lpMint(prefundedGroup).address;
const atom = addresses.atomMint(prefundedGroup, 0).address;
const mask = 3;
const wrapperMint = addresses.wrapperMint(prefundedGroup, mask).address;
const collateralMint = addresses.testMint().address;
const prefunded = [
  addresses.config().address, collateralMint, deriveAta(payer, collateralMint),
  prefundedGroup, addresses.vault(prefundedGroup), lp, deriveAta(payer, lp), atom, deriveAta(payer, atom),
  addresses.wrapper(prefundedGroup, mask).address, wrapperMint, deriveAta(payer, wrapperMint),
  addresses.escrow(prefundedGroup, mask, 0),
];
const lamports = await connection.getMinimumBalanceForRentExemption(0);
await sendAndConfirmTransaction(connection, new Transaction().add(...prefunded.map(toPubkey =>
  SystemProgram.transfer({ fromPubkey: payer, toPubkey, lamports }))), [signer]);
for (const info of await connection.getMultipleAccountsInfo(prefunded)) {
  assert.ok(info?.owner.equals(SystemProgram.programId) && info.data.length === 0 && info.lamports === lamports);
}

function run() {
  const result = spawnSync(command, args, { encoding: "utf8" });
  process.stderr.write(result.stderr);
  assert.equal(result.status, 0, result.error?.message);
  return result;
}

const first = run();
const marketLines = first.stdout.trim().split("\n");
assert.equal(marketLines.length, 6);
const keys = marketLines.map(line => {
  assert.match(line, /^[a-z]+-[a-z0-9]+ [1-9A-HJ-NP-Za-km-z]+$/);
  return new PublicKey(line.split(" ")[1]);
});
assert.equal(new Set(keys.map(key => key.toBase58())).size, 6);
assert.ok(keys.some(key => key.equals(prefundedGroup)));
for (const info of await connection.getMultipleAccountsInfo(prefunded)) {
  assert.ok(info && !info.owner.equals(SystemProgram.programId) && info.data.length > 0);
}
const before = await connection.getMultipleAccountsInfo(keys);
const ns = before.map((info, i) => {
  assert.ok(info);
  const { state } = decodeSorsAccount("Group", keys[i], info, SORS_PROGRAM_ID);
  assert.equal(state.status, "Open");
  assert.ok(state.q.some(value => value > 0n));
  return state.n;
});
assert.deepEqual(ns.sort((a, b) => a - b), [2, 2, 3, 4, 6, 8]);
const signatures = await connection.getSignaturesForAddress(payer);
assert.ok(signatures.length > 1);
const second = run();
assert.equal(second.stdout, first.stdout);
assert.equal(second.stderr.match(/existing Open, skipped/g)?.length, 6);
assert.deepEqual(await connection.getMultipleAccountsInfo(keys), before);
assert.deepEqual((await connection.getSignaturesForAddress(payer)).map(info => info.signature), signatures.map(info => info.signature));
console.log("Market seed E2E: wrong genesis rejected, six markets opened including prefunded accounts; rerun submitted no payer transactions");
