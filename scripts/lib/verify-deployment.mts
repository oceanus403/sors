import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import type { Connection } from "@solana/web3.js";

const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const PROGRAM_BYTES_OFFSET = 45;

export function assertExecutableProgram(program: { executable: boolean; owner: PublicKey } | null,
  programId: PublicKey, upgradeable: boolean): asserts program {
  assert.ok(program?.executable, `Program ${programId} is missing or not executable`);
  if (upgradeable) assert.ok(program.owner.equals(LOADER), "Deployed program has an unexpected loader");
}

export async function verifyDeployment(
  connection: Pick<Connection, "getMultipleAccountsInfo">,
  programId: PublicKey,
  authority: PublicKey,
  artifact: Buffer,
) {
  const [programData] = PublicKey.findProgramAddressSync([programId.toBuffer()], LOADER);
  const [program, data] = await connection.getMultipleAccountsInfo([programId, programData], "confirmed");
  assertExecutableProgram(program, programId, true);
  assert.ok(program.data.length === 36 && program.data.readUInt32LE(0) === 2, "Invalid loader Program state");
  assert.equal(new PublicKey(program.data.subarray(4)).toBase58(), programData.toBase58(), "ProgramData address mismatch");

  assert.ok(data && !data.executable && data.owner.equals(LOADER), `Invalid ProgramData account ${programData}`);
  assert.ok(data.data.length >= PROGRAM_BYTES_OFFSET && data.data.readUInt32LE(0) === 3, "Invalid loader ProgramData state");
  const slot = data.data.readBigUInt64LE(4);
  assert.equal(data.data[12], 1, "Deployed program has no upgrade authority");
  assert.equal(new PublicKey(data.data.subarray(13, PROGRAM_BYTES_OFFSET)).toBase58(), authority.toBase58(),
    "Deployed upgrade authority does not match the deployment keypair");

  const deployed = data.data.subarray(PROGRAM_BYTES_OFFSET);
  assert.ok(deployed.subarray(0, artifact.length).equals(artifact) && deployed.subarray(artifact.length).every(byte => byte === 0),
    "Deployed program bytes do not match the build artifact");
  return { programData, slot };
}
