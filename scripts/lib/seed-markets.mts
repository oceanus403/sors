import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { Keypair, PublicKey, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import {
  allMask, buildCreateUserAta, buildScenarioProof, connectSors, decodeSorsAccount, deriveAta, maskIndices,
  projectPrices, quoteTrade, reserveBound, SorsInstructions, verifyNetwork,
} from "@sors/sdk";
import type { Group, NetworkConfig } from "@sors/sdk";
import { ensureConfig } from "./config.mts";
import { readKeypairFile } from "./keypair-file.mts";
import { isSystemPlaceholder } from "./system-account.mts";
import { transactionRunner } from "./transactions.mts";
import { assertExecutableProgram } from "./verify-deployment.mts";

type MarketFixture = {
  name: string; asset_label: string; description: string; days: number; strikes: string[];
  b: string; fee_bps: number; lp: string; buy: string; atom: number; wrap_mask?: number;
  group: string; expiry: string; price: string; nonce: string; root: string; depth: 0; leaf_index: 0;
};
const split = 2_000_000n;
const wrap = 750_000n;
const { values } = parseArgs({ options: {
  localnet: { type: "boolean" },
  "rpc-url": { type: "string" },
  "expected-genesis-hash": { type: "string" },
  keypair: { type: "string" },
  "program-keypair": { type: "string" },
  "program-id": { type: "string" },
  help: { type: "boolean" },
} });
if (values.help) {
  console.error("Usage: scripts/devnet/seed-markets [--keypair PATH] [--program-keypair PATH] [--program-id ID] [--rpc-url URL]\n"
    + "Localnet: add --localnet --expected-genesis-hash HASH --keypair PATH");
} else {
  await seedMarkets();
}

async function seedMarkets() {
  const local = Boolean(values.localnet);
  const keypairPath = values.keypair ?? (local ? undefined : process.env.SORS_KEYPAIR);
  const programKeypairPath = values["program-keypair"] ?? (local ? undefined : process.env.SORS_PROGRAM_KEYPAIR);
  const expectedGenesisHash = values["expected-genesis-hash"];
  assert.ok(keypairPath, local ? "Localnet requires an explicitly funded --keypair" : "Supply --keypair or SORS_KEYPAIR");
  assert.equal(Boolean(expectedGenesisHash), local, "--expected-genesis-hash is required on localnet and only supported there");
  const declared = execFileSync(fileURLToPath(new URL("./program-id", import.meta.url)), { encoding: "utf8" }).trim();
  const config: NetworkConfig = local
    ? { network: "localnet", rpcUrl: values["rpc-url"] ?? `http://127.0.0.1:${process.env.SORS_LOCALNET_RPC_PORT ?? "8899"}`,
      expectedGenesisHash: expectedGenesisHash! }
    : { network: "devnet", rpcUrl: values["rpc-url"] ?? process.env.SORS_DEVNET_RPC_URL };
  const { connection, programId } = await connectSors(config);
  assert.equal(programId.toBase58(), declared, "SDK program ID differs from declare_id!");
  const selected = values["program-id"] ?? (local ? undefined : process.env.SORS_PROGRAM_ID);
  if (selected) assert.equal(new PublicKey(selected).toBase58(), declared, "Selected program ID differs from declare_id!");
  assertExecutableProgram(await connection.getAccountInfo(programId), programId, !local);
  if (programKeypairPath) assert.equal(readKeypair(programKeypairPath).publicKey.toBase58(), declared,
    "Program keypair differs from declare_id!");
  const payer = readKeypair(keypairPath);
  const user = payer.publicKey;
  const ix = new SorsInstructions(programId);
  const address = ix.addresses;
  const collateral = address.testMint().address;
  const { send } = transactionRunner(connection, payer, false, () => verifyNetwork(config, connection), console.error);
  const clock = await connection.getAccountInfo(SYSVAR_CLOCK_PUBKEY);
  assert.ok(clock, "Missing Clock sysvar");
  const now = clock.data.readBigInt64LE(32);

  const fixture: { version: number; cases: MarketFixture[] } =
    JSON.parse(readFileSync(new URL("../../tests/fixtures/scenarios/seed-markets.json", import.meta.url), "utf8"));
  assert.equal(fixture.version, 1);
  const markets = fixture.cases.map(row => {
    const groupId = createHash("sha256").update(`sors/seed-markets/v1/${row.name}`).digest().readBigUInt64LE();
    const group = address.group(user, groupId).address;
    const strikes = row.strikes.map(value => BigInt(value));
    const n = strikes.length + 1;
    const b = BigInt(row.b);
    const lp = BigInt(row.lp);
    const amount = BigInt(row.buy);
    assert.ok(row.days >= 30 && row.days <= 120 && Number.isInteger(row.days));
    assert.ok(lp >= reserveBound(b, n));
    assert.ok(row.atom >= 0 && row.atom < n);
    const observation = { price: BigInt(row.price), nonce: Buffer.from(row.nonce, "hex") };
    const sample = buildScenarioProof(new PublicKey(row.group), BigInt(row.expiry), [observation], row.leaf_index);
    assert.equal(sample.depth, row.depth);
    assert.equal(Buffer.from(sample.root).toString("hex"), row.root, `Fixture root mismatch: ${row.name}`);
    const proof = (expiry: bigint) => buildScenarioProof(group, expiry, [observation], row.leaf_index);
    return { row, groupId, group, strikes, n, b, lp, amount, proof };
  });
  assert.equal(new Set(markets.map(market => market.group.toBase58())).size, markets.length, "Duplicate market identities");
  const accounts = await connection.getMultipleAccountsInfo(markets.map(market => market.group));
  function assertMarket(market: (typeof markets)[number], state: Group) {
    const { row, groupId, strikes, n, b, proof } = market;
    const commitment = proof(state.expiry);
    assert.deepEqual({
      creator: state.creator.toBase58(), groupId: state.group_id, n: state.n, b: state.b, fee: state.fee_bps,
      label: Buffer.from(state.asset_label).subarray(0, state.asset_label_len).toString("ascii"),
      strikes: state.strikes.slice(0, state.n - 1), depth: state.depth, index: state.leaf_index, root: Buffer.from(state.root),
    }, {
      creator: user.toBase58(), groupId, n, b, fee: row.fee_bps, label: row.asset_label, strikes,
      depth: commitment.depth, index: commitment.leafIndex, root: Buffer.from(commitment.root),
    }, `Existing market parameters differ for ${row.name}`);
  }
  const existing = accounts.map((info, i) => {
    if (!info || isSystemPlaceholder(info)) return null;
    const market = markets[i];
    let state: Group;
    try {
      ({ state } = decodeSorsAccount("Group", market.group, info, programId));
    } catch (cause) {
      throw new Error(`Invalid existing group account for ${market.row.name}: expected a Sors group or an uninitialized System account`, { cause });
    }
    assertMarket(market, state);
    return state;
  });
  const missing = markets.filter((_, i) => !existing[i]);
  await ensureConfig(connection, ix, user, instruction => {
    assert.ok(missing.length === markets.length, "Missing config for existing groups");
    return send(null, "initialize_config", instruction);
  });
  if (missing.length) await send(null, "create_collateral_ata", buildCreateUserAta(user, user, collateral));

  for (const [i, market] of markets.entries()) {
    const { row, groupId, group, strikes, n, b, lp, amount, proof } = market;
    const exists = existing[i];
    if (exists) {
      const status = exists.status === "Open" && exists.expiry <= now ? "expired" : exists.status;
      console.error(`${row.name}: existing ${status}, skipped${status === "Funding" ? "; market is not open" : ""}`);
      console.log(`${row.name} ${group}`);
      continue;
    }
    console.error(`${row.name}: ${row.description} Activity is seeded by the deployer, not organic.`);
    const expiry = now + BigInt(row.days) * 86_400n;
    const commitment = proof(expiry);
    const shape = { address: group, state: { n } };
    const buyMask = 1 << row.atom;
    const zeros = Array<bigint>(n).fill(0n);
    const quote = quoteTrade(zeros, zeros, b, row.fee_bps, buyMask, amount, "buy");
    await send(n, "faucet", ix.buildFaucet(user, lp + split + quote.cash));
    await send(n, "initialize_group", ix.buildInitializeGroup(user, {
      group_id: groupId, asset_label: row.asset_label, expiry, strikes, b, fee_bps: row.fee_bps,
      root: commitment.root, depth: commitment.depth, leaf_index: commitment.leafIndex,
    }));
    await send(n, "initialize_atoms", Array.from({ length: n }, (_, atom) => ix.buildInitializeAtom(shape, user, atom)));
    await send(n, "create_claim_atas", Array.from({ length: n }, (_, atom) =>
      buildCreateUserAta(user, user, address.atomMint(group, atom).address)));
    await send(n, "create_lp_ata", buildCreateUserAta(user, user, address.lpMint(group).address));
    await send(n, "lp_deposit", ix.buildLpDeposit(group, user, lp));
    const readGroup = async () => {
      const info = await connection.getAccountInfo(group);
      assert.ok(info, `Missing seeded group ${row.name}`);
      return decodeSorsAccount("Group", group, info, programId);
    };
    const funded = await readGroup();
    const open = [ix.buildOpenGroup(group, user), ix.buildBuy(funded, user, buyMask, amount), ix.buildSplit(shape, user, split)];
    const mask = row.wrap_mask;
    if (mask !== undefined) {
      open.push(ix.buildInitializeWrapper(shape, user, mask),
        ...maskIndices(mask, n).map(atom => ix.buildInitializeWrapperEscrow(shape, user, mask, atom)),
        buildCreateUserAta(user, user, address.wrapperMint(group, mask).address),
        ix.buildActivateWrapper(shape, user, mask), ix.buildWrap(shape, user, mask, wrap));
    }
    await send(n, "open_and_seed", open);
    const { state } = await readGroup();
    assertMarket(market, state);
    assert.equal(state.status, "Open");
    assert.equal(state.expiry, expiry);
    assert.equal(state.atom_init_mask, allMask(n));
    assert.deepEqual(state.q, quote.qNext);
    assert.deepEqual(state.l, quote.lNext.map((value, atom) => atom < n ? value + split : value));
    const balance = await connection.getTokenAccountBalance(address.vault(group));
    assert.equal(BigInt(balance.value.amount), lp + quote.cash + split);
    if (mask !== undefined) {
      const mint = address.wrapperMint(group, mask).address;
      const token = await connection.getAccountInfo(deriveAta(user, mint));
      assert.ok(token?.owner.equals(TOKEN_PROGRAM_ID), "Missing seeded wrapper ATA");
      const balance = await connection.getTokenAccountBalance(deriveAta(user, mint));
      assert.equal(BigInt(balance.value.amount), wrap);
    }
    const prices = projectPrices(state.q.slice(0, n), b);
    const numerators = prices.numerators.slice(0, n);
    assert.ok(numerators.some(value => value !== numerators[0]), "Expected non-uniform seeded prices");
    console.error(`${row.name}: prices=[${numerators.join(",")}]/${prices.denominator}`);
    console.log(`${row.name} ${group}`);
  }
}

function readKeypair(path: string): Keypair {
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readKeypairFile(path))));
}
