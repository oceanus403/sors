import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { TOKEN_PROGRAM_ID, unpackAccount, unpackMint } from "@solana/spl-token";
import { SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import type { Connection, Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import {
  allMask, buildCreateUserAta, decodeConfig, decodeSorsAccount, deriveAta, getSorsIdl, maskIndices,
  projectPrices, SorsInstructions,
} from "@sors/sdk";
import { demoScenario } from "./scenarios.mts";
import { transactionRunner } from "./transactions.mts";

const B = 4_000_000n;
const FEE_BPS = 20;
const FAUCET = 50_000_000n;
const SPLIT = 1_000_000n;
const MERGE = 250_000n;
const WRAP = 200_000n;

export async function runFlow(connection: Connection, payer: Keypair, programId: PublicKey,
  sizes: readonly number[], expiryOffset: bigint, measure: boolean, checkGenesis: () => Promise<void>) {
  const ix = new SorsInstructions(programId);
  const address = ix.addresses;
  const user = payer.publicKey;
  const { send, rows } = transactionRunner(connection, payer, measure, checkGenesis);
  const config = address.config().address;
  const collateralMint = address.testMint().address;
  const collateralAta = deriveAta(user, collateralMint);
  const account = async (key: PublicKey) => {
    const info = await connection.getAccountInfo(key);
    assert.ok(info, `Missing account ${key}`);
    return info;
  };
  const initialConfig = await connection.getAccountInfo(config);
  if (!initialConfig) await send(null, "initialize_config", ix.buildInitializeConfig(user), { setup: true });
  const configInfo = initialConfig ?? await account(config);
  assert.equal(configInfo.owner.toBase58(), programId.toBase58(), "Config account owner mismatch");
  assert.equal(configInfo.executable, false, "Config must be a data account");
  const configState = decodeConfig(configInfo.data);
  assert.deepEqual({ ...configState, test_mint: configState.test_mint.toBase58() }, {
    version: 1, bump: address.config().bump, test_mint_bump: address.testMint().bump,
    test_mint: collateralMint.toBase58(),
  }, "Config contents mismatch");
  const mintInfo = await account(collateralMint);
  assert.equal(mintInfo.owner.toBase58(), TOKEN_PROGRAM_ID.toBase58(), "Test mint owner mismatch");
  const mint = unpackMint(collateralMint, mintInfo, TOKEN_PROGRAM_ID);
  assert.deepEqual({
    mintAuthority: mint.mintAuthority?.toBase58(), freezeAuthority: mint.freezeAuthority?.toBase58() ?? null,
    decimals: mint.decimals, initialized: mint.isInitialized,
  }, { mintAuthority: config.toBase58(), freezeAuthority: null, decimals: 6, initialized: true }, "Test mint parameters mismatch");
  if (initialConfig) console.log(`Verified existing config ${config}; skipping initialize_config`);
  await send(null, "create_collateral_ata", buildCreateUserAta(user, user, collateralMint), { setup: true });
  const initialCollateral = unpackAccount(collateralAta, await account(collateralAta), TOKEN_PROGRAM_ID).amount;
  await send(null, "faucet", ix.buildFaucet(user, FAUCET));
  let collateral = initialCollateral + FAUCET;
  assert.equal(unpackAccount(collateralAta, await account(collateralAta), TOKEN_PROGRAM_ID).amount, collateral);

  const chainTime = async () => (await account(SYSVAR_CLOCK_PUBKEY)).data.readBigInt64LE(32);
  const settlement: (() => Promise<void>)[] = [];
  for (const n of sizes) {
    const all = allMask(n);
    const widest = all ^ (1 << (n - 1));
    const groupId = randomBytes(8).readBigUInt64LE();
    const group = address.group(user, groupId).address;
    const shape = { address: group, state: { n } };
    const readGroup = async () => decodeSorsAccount("Group", group, await account(group), programId);
    const expiry = await chainTime() + expiryOffset;
    const strikes = Array.from({ length: n - 1 }, (_, i) => BigInt(i + 1) * 1_000_000n);
    const depth = n === 8 ? 16 : 0;
    const { observation, proof } = demoScenario(depth, group, expiry);
    const expectedWinner = strikes.filter(strike => strike < observation.price).length;
    console.log(`n=${n} group=${group} expiry=${expiry} depth=${depth} leaf=${proof.leafIndex} fixture-price=${observation.price} root=${Buffer.from(proof.root).toString("hex")}`);
    const args = {
      group_id: groupId, strikes, asset_label: "TEST", expiry, b: B, fee_bps: FEE_BPS,
      root: proof.root, depth: proof.depth, leaf_index: proof.leafIndex,
    };
    const vault = address.vault(group);
    const lpMint = address.lpMint(group).address;
    const lpAta = deriveAta(user, lpMint);
    const atomMints = Array.from({ length: n }, (_, i) => address.atomMint(group, i).address);
    const atomAtas = atomMints.map(mint => deriveAta(user, mint));
    const wrapper = address.wrapper(group, widest).address;
    const wrapperMint = address.wrapperMint(group, widest).address;
    const wrapperAta = deriveAta(user, wrapperMint);
    const indices = maskIndices(widest, n);
    const escrows = indices.map(i => address.escrow(group, widest, i));
    const tracked = [group, vault, collateralAta, lpMint, lpAta, ...atomMints, ...atomAtas];
    const q = Array<bigint>(8).fill(0n);
    const liability = Array<bigint>(8).fill(0n);
    let status = "Funding";
    let pool = 0n;
    let shares = 0n;
    let wrapped = 0n;
    let wrapperSetup = false;
    let winner: number | null = null;

    async function assertState() {
      const infos = await connection.getMultipleAccountsInfo(tracked);
      function info(key: PublicKey) {
        const entry = infos[tracked.findIndex(address => address.equals(key))];
        assert.ok(entry, `Missing tracked account ${key}`);
        return entry;
      }
      const { state } = decodeSorsAccount("Group", group, info(group), programId);
      assert.equal(state.status, status);
      assert.equal(state.n, n);
      assert.equal(state.b, B);
      assert.equal(state.fee_bps, FEE_BPS);
      assert.equal(state.atom_init_mask, all);
      assert.deepEqual(state.strikes.slice(0, n - 1), strikes);
      assert.equal(state.expiry, expiry);
      assert.equal(state.depth, proof.depth);
      assert.equal(state.leaf_index, proof.leafIndex);
      assert.deepEqual(Buffer.from(state.root), Buffer.from(proof.root));
      assert.deepEqual(state.q, q);
      assert.deepEqual(state.l, liability);
      assert.equal(state.winner, winner);
      assert.equal(state.terminal_price, winner === null ? null : observation.price);

      function token(key: PublicKey, mint: PublicKey, owner: PublicKey, amount: bigint) {
        const value = unpackAccount(key, info(key), TOKEN_PROGRAM_ID);
        assert.ok(value.mint.equals(mint) && value.owner.equals(owner), `Incorrect token mint/owner for ${key}`);
        assert.equal(value.amount, amount, `Token balance for ${key}`);
      }
      function supply(key: PublicKey, amount: bigint, authority: PublicKey) {
        const mint = unpackMint(key, info(key), TOKEN_PROGRAM_ID);
        assert.equal(mint.supply, amount, `Mint supply for ${key}`);
        assert.equal(mint.decimals, 6);
        assert.ok(mint.mintAuthority?.equals(authority));
        assert.equal(mint.freezeAuthority, null);
      }
      token(collateralAta, collateralMint, user, collateral);
      token(vault, collateralMint, group, pool);
      token(lpAta, lpMint, user, shares);
      supply(lpMint, shares, group);
      for (let i = 0; i < n; i++) {
        supply(atomMints[i], liability[i], group);
        token(atomAtas[i], atomMints[i], user, liability[i] - (indices.includes(i) ? wrapped : 0n));
        if (winner === null || winner === i) assert.ok(pool >= liability[i]);
      }
      if (wrapperSetup) {
        const wrappedState = decodeSorsAccount("Wrapper", wrapper, info(wrapper), programId).state;
        assert.equal(wrappedState.active, true);
        assert.equal(wrappedState.escrow_init_mask, widest);
        supply(wrapperMint, wrapped, wrapper);
        token(wrapperAta, wrapperMint, user, wrapped);
        indices.forEach((i, j) => token(escrows[j], atomMints[i], wrapper, wrapped));
      }
    }

    async function reject(operation: string, instruction: TransactionInstruction, error: string) {
      const before = await connection.getMultipleAccountsInfo(tracked);
      await send(n, operation, instruction, { error });
      assert.deepEqual(await connection.getMultipleAccountsInfo(tracked), before, `${operation} changed tracked accounts`);
    }

    await send(n, "initialize_group", ix.buildInitializeGroup(user, args), { setup: true });
    for (let i = 0; i < n; i++) {
      await send(n, "initialize_atom", ix.buildInitializeAtom(shape, user, i), { setup: true });
    }
    await send(n, "create_lp_ata", buildCreateUserAta(user, user, lpMint), { setup: true });
    for (const mint of atomMints) await send(n, "create_atom_ata", buildCreateUserAta(user, user, mint), { setup: true });
    const reserve = (B * BigInt(n - 1) + BigInt(2 * n - 1)) / BigInt(2 * n);
    await send(n, "lp_deposit", ix.buildLpDeposit(group, user, reserve - 1n));
    pool = shares = reserve - 1n;
    collateral -= pool;
    await assertState();
    await reject("open_below_reserve", ix.buildOpenGroup(group, user), "InsufficientReserve");
    await reject("lp_withdraw_excess", ix.buildLpWithdrawFunding(group, user, shares + 1n), "InsufficientBalance");
    await send(n, "lp_deposit_top_up", ix.buildLpDeposit(group, user, 11n));
    pool += 11n;
    shares += 11n;
    collateral -= 11n;
    await assertState();
    await send(n, "lp_withdraw_funding", ix.buildLpWithdrawFunding(group, user, 10n));
    pool -= 10n;
    shares -= 10n;
    collateral += 10n;
    await assertState();
    await send(n, "open_group", ix.buildOpenGroup(group, user));
    status = "Open";
    await assertState();
    await reject("lp_withdraw_open", ix.buildLpWithdrawFunding(group, user, 1n), "InvalidStatus");
    const open = await readGroup();
    const resolve = ix.buildResolve(open, user, observation, proof.siblings);
    await reject("freeze_before_expiry", ix.buildFreeze(group, user), "NotExpired");
    await reject("resolve_before_expiry", resolve, "NotExpired");
    // The SDK does not build an LP exit for an open group; use the post-resolution
    // account layout to verify the on-chain status guard independently.
    await reject("lp_exit_open", ix.buildLpExit({
      address: group, state: { ...open.state, status: "Resolved", winner: expectedWinner },
    }, user, shares, 0n), "InvalidStatus");

    async function roundTrip(mask: number, quantity: bigint, name: string) {
      const legs = maskIndices(mask, n);
      const k = BigInt(legs.length);
      // All coordinates remain active for these trades. Compute the exact potential delta
      // independently of the SDK quote and keep the buy and sell rounding directions separate.
      assert.ok(B > k * quantity);
      const denominator = 2n * B * BigInt(n);
      const numerator = 2n * B * k * quantity + quantity * quantity * k * (BigInt(n) - k);
      const fee = (gross: bigint) => (gross * BigInt(FEE_BPS) + 9_999n) / 10_000n;
      const buyGross = (numerator + denominator - 1n) / denominator;
      const sellGross = numerator / denominator;
      const paid = buyGross + fee(buyGross);
      const received = sellGross - fee(sellGross);
      const buy = ix.buildBuy(await readGroup(), user, mask, quantity);
      assert.equal(buy.data.readBigUInt64LE(buy.data.length - 8), paid);
      if (name === "singleton") {
        const rejected = ix.buildBuy(await readGroup(), user, mask, quantity);
        rejected.data.writeBigUInt64LE(paid - 1n, rejected.data.length - 8);
        await reject("buy_below_max_payment", rejected, "SlippageExceeded");
      }
      const printExposure = (step: string) =>
        console.log(`n=${n} ${name} ${step}: vault=${pool} liabilities=[${liability.slice(0, n)}]`);
      printExposure("before buy");
      await send(n, `buy_${name}`, buy);
      pool += paid;
      collateral -= paid;
      legs.forEach(i => { q[i] += quantity; liability[i] += quantity; });
      await assertState();
      printExposure("after buy");
      const prices = projectPrices(q.slice(0, n), B);
      assert.equal(prices.denominator, BigInt(n) * B);
      assert.deepEqual(prices.numerators.slice(0, n), q.slice(0, n).map(position => BigInt(n) * position - k * quantity + B));
      assert.equal(prices.numerators.reduce((sum, price) => sum + price, 0n), prices.denominator);
      const thresholds = strikes.map((strike, i) =>
        `S>${strike}:${prices.maskNumerator(all ^ ((1 << (i + 1)) - 1))}/${prices.denominator}`);
      console.log(`n=${n} ${name} marginal threshold prices: ${thresholds.join(" ")}`);
      const sell = ix.buildSell(await readGroup(), user, mask, quantity);
      assert.equal(sell.data.readBigUInt64LE(sell.data.length - 8), received);
      await send(n, `sell_${name}`, sell);
      pool -= received;
      collateral += received;
      legs.forEach(i => { q[i] -= quantity; liability[i] -= quantity; });
      await assertState();
      printExposure("after sell");
    }
    await roundTrip(1, 1_000_000n, "singleton");
    if (n > 2) await roundTrip(widest, 100_000n, "widest");
    await send(n, "split_full", ix.buildSplit(shape, user, SPLIT));
    collateral -= SPLIT;
    pool += SPLIT;
    for (let i = 0; i < n; i++) liability[i] += SPLIT;
    await assertState();
    await reject("merge_excess", ix.buildMerge(shape, user, SPLIT + 1n), "InsufficientBalance");
    await send(n, "merge_full", ix.buildMerge(shape, user, MERGE));
    collateral += MERGE;
    pool -= MERGE;
    for (let i = 0; i < n; i++) liability[i] -= MERGE;
    await assertState();

    // At n=2 a proper subset can only be a singleton; wrappers do not exist.
    if (n > 2) {
      await send(n, "initialize_wrapper", ix.buildInitializeWrapper(shape, user, widest), { setup: true });
      for (const index of indices) {
        await send(n, "initialize_wrapper_escrow", ix.buildInitializeWrapperEscrow(shape, user, widest, index), { setup: true });
      }
      await send(n, "create_wrapper_ata", buildCreateUserAta(user, user, wrapperMint), { setup: true });
      tracked.push(wrapper, wrapperMint, wrapperAta, ...escrows);
      await reject("wrap_inactive", ix.buildWrap(shape, user, widest, WRAP), "WrapperInactive");
      await send(n, "activate_wrapper", ix.buildActivateWrapper(shape, user, widest), { setup: true });
      wrapperSetup = true;
      await assertState();
      await send(n, "wrap_widest", ix.buildWrap(shape, user, widest, WRAP));
      wrapped = WRAP;
      await assertState();
      await send(n, "unwrap_widest", ix.buildUnwrap(shape, user, widest, WRAP));
      wrapped = 0n;
      await assertState();
    }

    settlement.push(async () => {
      console.log(`n=${n} waiting for chain clock to reach ${expiry}`);
      const deadline = Date.now() + (Number(expiryOffset) + 60) * 1000;
      while (await chainTime() < expiry) {
        assert.ok(Date.now() < deadline, `Chain clock did not reach expiry for ${group}`);
        await setTimeout(500);
      }
      await reject("split_after_expiry", ix.buildSplit(shape, user, 1n), "Expired");
      await send(n, "freeze", ix.buildFreeze(group, user));
      status = "Frozen";
      await assertState();
      const badProof = ix.buildResolve(await readGroup(), user, observation, proof.siblings);
      badProof.data[16] ^= 1; // 8-byte discriminator, u64 price, then nonce.
      await reject("resolve_wrong_nonce", badProof, "InvalidProof");
      if (depth > 0) {
        const wrongSibling = ix.buildResolve(await readGroup(), user, observation, proof.siblings);
        wrongSibling.data[wrongSibling.data.length - 1] ^= 1;
        await reject("resolve_wrong_sibling", wrongSibling, "InvalidProof");
      }
      await send(n, `resolve_depth_${depth}`, resolve);
      winner = expectedWinner;
      status = "Resolved";
      await assertState();
      await reject("resolve_replay", resolve, "AlreadyResolved");

      const resolved = await readGroup();
      const loser = (winner + 1) % n;
      const lose = ix.buildRedeem(resolved, user, 1n);
      const redeemAccounts = getSorsIdl().instructions.find(instruction => instruction.name === "redeem")!.accounts;
      lose.keys[redeemAccounts.findIndex(meta => meta.name === "winning_mint")].pubkey = atomMints[loser];
      lose.keys[redeemAccounts.findIndex(meta => meta.name === "user_claim")].pubkey = atomAtas[loser];
      await reject("redeem_losing_claim", lose, "NotWinningOutcome");

      async function redeem(amount: bigint, label: string) {
        await send(n, label, ix.buildRedeem(await readGroup(), user, amount));
        liability[expectedWinner] -= amount;
        pool -= amount;
        collateral += amount;
        await assertState();
      }
      await redeem(250_000n, "redeem");
      const equity = pool - liability[winner];
      await reject("lp_exit_above_minimum", ix.buildLpExit(resolved, user, shares, equity + 1n), "SlippageExceeded");
      const partialShares = shares / 3n;
      const partialPayout = equity * partialShares / shares;
      await send(n, "lp_exit_partial", ix.buildLpExit(resolved, user, partialShares, partialPayout));
      shares -= partialShares;
      pool -= partialPayout;
      collateral += partialPayout;
      await assertState();
      const remainder = equity - partialPayout;
      await send(n, "lp_exit", ix.buildLpExit(resolved, user, shares, remainder));
      shares = 0n;
      pool -= remainder;
      collateral += remainder;
      await assertState();
      assert.equal(pool, liability[winner], "Final LP exit must leave the entire winner reserve");
      await redeem(liability[winner], "redeem_after_lp_exit");

      console.log(`n=${n} final ` + JSON.stringify({
        status, winner, terminalPrice: observation.price, collateral, vault: pool, lpShares: shares, q: q.slice(0, n),
        atomBalances: liability.slice(0, n), wrapper: n > 2 ? wrapped : null,
      }, (_, value) => typeof value === "bigint" ? value.toString() : value));
    });

    if (measure) {
      const cancelId = randomBytes(8).readBigUInt64LE();
      const cancelGroup = address.group(user, cancelId).address;
      const cancelExpiry = expiry + expiryOffset;
      const { proof: cancelProof } = demoScenario(0, cancelGroup, cancelExpiry);
      await send(n, "initialize_cancel_group", ix.buildInitializeGroup(user, {
        ...args, group_id: cancelId, expiry: cancelExpiry, root: cancelProof.root,
        depth: cancelProof.depth, leaf_index: cancelProof.leafIndex,
      }), { setup: true });
      await send(n, "cancel_group", ix.buildCancelGroup(cancelGroup, user));
      const canceled = decodeSorsAccount("Group", cancelGroup, await account(cancelGroup), programId);
      assert.equal(canceled.state.status, "Canceled");
    }
  }
  for (const settle of settlement) await settle();
  return rows;
}
