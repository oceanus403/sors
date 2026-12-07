import assert from "node:assert/strict";
import { TOKEN_PROGRAM_ID, unpackMint } from "@solana/spl-token";
import type { Connection, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { decodeConfig, SorsInstructions } from "@sors/sdk";
import { isSystemPlaceholder } from "./system-account.mts";

export async function ensureConfig(connection: Connection, ix: SorsInstructions, user: PublicKey,
  initialize: (instruction: TransactionInstruction) => Promise<unknown>) {
  const address = ix.addresses;
  const config = address.config().address;
  const collateralMint = address.testMint().address;
  let configInfo = await connection.getAccountInfo(config);
  const existing = configInfo !== null && !isSystemPlaceholder(configInfo);
  if (!existing) {
    await initialize(ix.buildInitializeConfig(user));
    configInfo = await connection.getAccountInfo(config);
  }
  assert.ok(configInfo, `Missing account ${config}`);
  assert.equal(configInfo.owner.toBase58(), ix.programId.toBase58(), "Config account owner mismatch");
  assert.equal(configInfo.executable, false, "Config must be a data account");
  const configState = decodeConfig(configInfo.data);
  assert.deepEqual({ ...configState, test_mint: configState.test_mint.toBase58() }, {
    version: 1, bump: address.config().bump, test_mint_bump: address.testMint().bump,
    test_mint: collateralMint.toBase58(),
  }, "Config contents mismatch");
  const mintInfo = await connection.getAccountInfo(collateralMint);
  assert.ok(mintInfo, `Missing account ${collateralMint}`);
  assert.equal(mintInfo.owner.toBase58(), TOKEN_PROGRAM_ID.toBase58(), "Test mint owner mismatch");
  const mint = unpackMint(collateralMint, mintInfo, TOKEN_PROGRAM_ID);
  assert.deepEqual({
    mintAuthority: mint.mintAuthority?.toBase58(), freezeAuthority: mint.freezeAuthority?.toBase58() ?? null,
    decimals: mint.decimals, initialized: mint.isInitialized,
  }, { mintAuthority: config.toBase58(), freezeAuthority: null, decimals: 6, initialized: true }, "Test mint parameters mismatch");
  return existing;
}
