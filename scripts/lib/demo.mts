import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { connectSors, SorsAddresses, SORS_PROGRAM_ID, verifyNetwork } from "@sors/sdk";
import type { NetworkConfig } from "@sors/sdk";
import { runFlow } from "./flow.mts";
import { readKeypairFile } from "./keypair-file.mts";
import { COMPUTE_UNITS, PACKET_BYTES } from "./transactions.mts";

const network = process.argv[2];
assert.ok(network === "localnet" || network === "devnet", "Expected localnet or devnet");
const { values } = parseArgs({ args: process.argv.slice(3), options: {
  "rpc-url": { type: "string", default: network === "devnet" ? process.env.SORS_DEVNET_RPC_URL :
    `http://127.0.0.1:${process.env.SORS_LOCALNET_RPC_PORT ?? "8899"}` },
  "expected-genesis-hash": { type: "string" },
  keypair: { type: "string", default: network === "devnet" ? process.env.SORS_KEYPAIR : undefined },
  "program-id": { type: "string", default: network === "devnet" ? process.env.SORS_PROGRAM_ID : undefined },
  "expiry-seconds": { type: "string", default: network === "devnet" ? "180" : "60" },
  "runtime-json": { type: "string" },
} });
const reportPath = values["runtime-json"];
assert.ok(!reportPath || network === "localnet", "Runtime measurements require a fresh local validator");
assert.ok(network === "localnet" || values.keypair, "Devnet requires an explicitly funded --keypair or SORS_KEYPAIR");
assert.match(values["expiry-seconds"]!, /^[1-9][0-9]{0,4}$/);
const expiryOffset = BigInt(values["expiry-seconds"]!);
const repo = new URL("../../", import.meta.url);
const provenance = reportPath ? JSON.parse(readFileSync(new URL("target/deploy/sors-build.json", repo), "utf8")) : null;
if (provenance) {
  const digest = createHash("sha256").update(readFileSync(new URL("target/deploy/sors.so", repo))).digest("hex");
  assert.equal(digest, provenance.sbfSha256, "Program artifact changed since scripts/build recorded its provenance");
}

const declared = execFileSync(fileURLToPath(new URL("scripts/lib/program-id", repo)), { encoding: "utf8" }).trim();
assert.equal(SORS_PROGRAM_ID.toBase58(), declared, "SDK program ID differs from declare_id!");
const programId = values["program-id"] ? new PublicKey(values["program-id"]) : SORS_PROGRAM_ID;
assert.equal(programId.toBase58(), declared, "Selected program ID differs from declare_id!");
const rpcConfig = { programId, rpcUrl: values["rpc-url"] };
const expectedGenesisHash = values["expected-genesis-hash"];
assert.ok(network !== "localnet" || expectedGenesisHash, "Localnet requires --expected-genesis-hash from the validator setup");
const config: NetworkConfig = network === "localnet" ?
  { ...rpcConfig, network, expectedGenesisHash: expectedGenesisHash! } : { ...rpcConfig, network };
const { connection } = await connectSors(config);
const program = await connection.getAccountInfo(programId);
assert.ok(program?.executable, `Sors ${programId} is not deployed on ${network}`);
if (network === "devnet") {
  assert.equal(program.owner.toBase58(), "BPFLoaderUpgradeab1e11111111111111111111111",
    "Devnet Sors executable is not owned by the upgradeable loader");
}
const payer = values.keypair ?
  Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readKeypairFile(values.keypair)))) : Keypair.generate();

console.log(`${network} program=${programId} payer=${payer.publicKey}; public test scenarios, not a live oracle`);
if (!values.keypair) {
  const airdrop = await connection.requestAirdrop(payer.publicKey, 5 * LAMPORTS_PER_SOL);
  console.log(`SOL airdrop: ${airdrop}`);
  const result = await connection.confirmTransaction({ signature: airdrop, ...await connection.getLatestBlockhash() }, "confirmed");
  assert.equal(result.value.err, null);
}
if (reportPath) {
  const addresses = new SorsAddresses(programId);
  assert.equal(await connection.getAccountInfo(addresses.config().address), null, "Runtime setup requires a fresh ledger");
}

const sizes = reportPath ? [2, 4, 8] : [4, 8];
const rows = await runFlow(connection, payer, programId, sizes, expiryOffset, Boolean(reportPath),
  () => verifyNetwork(config, connection));
if (reportPath) {
  const cwd = fileURLToPath(repo);
  const command = (name: string, ...args: string[]) => execFileSync(name, args, { cwd, encoding: "utf8" }).trim();
  writeFileSync(reportPath, JSON.stringify({
    ...provenance,
    network, programId: programId.toBase58(),
    clusterVersion: await connection.getVersion(),
    tools: { anchor: command("anchor", "--version"), solana: command("solana", "--version"),
      rust: command("rustc", "--version"), node: process.version },
    outcomeCounts: sizes, limits: { transactionBytes: PACKET_BYTES, computeUnits: COMPUTE_UNITS },
    transactions: rows,
  }, null, 2) + "\n");
}
