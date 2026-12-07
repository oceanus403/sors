import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { verifyDeployment } from "../../scripts/lib/verify-deployment.mts";

const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const programId = Keypair.generate().publicKey;
const authority = Keypair.generate().publicKey;
const [programData] = PublicKey.findProgramAddressSync([programId.toBuffer()], loader);
const artifact = Buffer.from([1, 2, 3]);

function fixture() {
  const program = { data: Buffer.alloc(36), executable: true, owner: loader, lamports: 1 };
  program.data.writeUInt32LE(2);
  programData.toBuffer().copy(program.data, 4);
  const data = { data: Buffer.alloc(60), executable: false, owner: loader, lamports: 1 };
  data.data.writeUInt32LE(3);
  data.data.writeBigUInt64LE(42n, 4);
  data.data[12] = 1;
  authority.toBuffer().copy(data.data, 13);
  artifact.copy(data.data, 45);
  const verify = () => verifyDeployment({
    async getMultipleAccountsInfo(keys, commitment) {
      assert.deepEqual(keys, [programId, programData]);
      assert.equal(commitment, "confirmed");
      return [program, data];
    },
  }, programId, authority, artifact);
  return { program, data, verify };
}

test("deployment verification accepts matching ProgramData with zero padding", async () => {
  assert.deepEqual(await fixture().verify(), { programData, slot: 42n });
});

test("deployment verification rejects invalid accounts, authority or artifact bytes", async () => {
  const wrongOwner = fixture();
  wrongOwner.program.owner = SystemProgram.programId;
  await assert.rejects(wrongOwner.verify, /unexpected loader/);
  const wrongProgramData = fixture();
  wrongProgramData.program.data[4] ^= 1;
  await assert.rejects(wrongProgramData.verify, /ProgramData address mismatch/);
  const wrongAuthority = fixture();
  wrongAuthority.data.data[13] ^= 1;
  await assert.rejects(wrongAuthority.verify, /upgrade authority does not match/);
  const wrongBytes = fixture();
  wrongBytes.data.data[45] ^= 1;
  await assert.rejects(wrongBytes.verify, /bytes do not match/);
});
