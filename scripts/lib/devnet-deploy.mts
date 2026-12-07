import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Keypair, PublicKey } from "@solana/web3.js";
import { connectSors, DEVNET_GENESIS_HASH, resolveNetwork, verifyNetwork } from "@sors/sdk";
import { checkKeypairFile } from "./keypair-file.mts";
import { verifyDeployment } from "./verify-deployment.mts";

const { values } = parseArgs({ options: {
  "rpc-url": { type: "string", default: process.env.SORS_DEVNET_RPC_URL },
  keypair: { type: "string", default: process.env.SORS_KEYPAIR },
  "program-keypair": { type: "string", default: process.env.SORS_PROGRAM_KEYPAIR },
  "check-genesis": { type: "boolean" },
} });
const config = { network: "devnet" as const, rpcUrl: values["rpc-url"] };
const { connection, programId } = await connectSors(config);
console.log(`Verified Devnet genesis: ${DEVNET_GENESIS_HASH}`);
if (!values["check-genesis"]) {
  const payer = values.keypair;
  const program = values["program-keypair"];
  if (!payer || !program) throw new Error("Supply --keypair and --program-keypair (or SORS_KEYPAIR and SORS_PROGRAM_KEYPAIR)");
  const keypair = resolve(payer);
  const programKeypair = resolve(program);
  checkKeypairFile(keypair);
  checkKeypairFile(programKeypair);
  const cwd = fileURLToPath(new URL("../../", import.meta.url));
  const declared = execFileSync("scripts/lib/program-id", { cwd, encoding: "utf8" }).trim();
  assert.equal(programId.toBase58(), declared, "SDK program ID differs from declare_id!");
  const authority = new PublicKey(execFileSync("solana-keygen", ["pubkey", keypair], { encoding: "utf8" }).trim());
  execFileSync("scripts/build", ["--program-keypair", programKeypair], { cwd, stdio: "inherit" });
  const artifact = readFileSync(resolve(cwd, "target/deploy/sors.so"));
  await verifyNetwork(config, connection);
  const buffer = Keypair.generate();
  const rpcUrl = resolveNetwork(config).rpcUrl;
  try {
    execFileSync("solana", ["--url", rpcUrl, "--commitment", "confirmed", "--keypair", keypair, "program", "deploy",
      "--program-id", programKeypair, "--upgrade-authority", keypair, "--buffer", "-", "target/deploy/sors.so"],
    { cwd, input: JSON.stringify([...buffer.secretKey]), stdio: ["pipe", "ignore", "ignore"] });
  } catch {
    throw new Error("Solana CLI deployment failed; check the Devnet RPC, payer balance, and upgrade authority");
  }
  const { programData, slot } = await verifyDeployment(connection, programId, authority, artifact);
  console.log(`Verified deployment: program=${programId} programData=${programData} slot=${slot}`);
}
