import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { address, getTransactionDecoder, lamports as toLamports } from "@solana/kit";
import { AccountLayout, MintLayout, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { Keypair } from "@solana/web3.js";
import type { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { FailedTransactionMetadata, LiteSVM } from "litesvm";
import {
  buildCreateUserAta, buildScenarioProof, buildTransaction, decodeConfig, decodeGroup, decodeWrapper,
  deriveAta, getSorsIdl, quoteLpExit, quoteTrade, reserveBound, SorsInstructions, winnerIndex,
} from "../src/index.ts";
import type { Side } from "../src/index.ts";

const programPath = fileURLToPath(new URL("../../../target/deploy/sors.so", import.meta.url));
const fee = 5_000n;
const b = 3_000_000n;
const feeBps = 100;
const strikes = [100n, 200n];
const n = strikes.length + 1;
const expiry = 2_000_000_000n;
const observation = { price: 200n, nonce: new Uint8Array(32).fill(42) };
test("all SDK instruction builders execute against the built Sors program", () => {
  assert.ok(existsSync(programPath), "Missing target/deploy/sors.so; run anchor build first");
  const svm = new LiteSVM();
  const ix = new SorsInstructions();
  const { addresses, programId } = ix;
  const idl = getSorsIdl();
  const executed = new Set<string>();
  const key = (pubkey: PublicKey) => address(pubkey.toBase58());
  svm.addProgramFromFile(key(programId), programPath);

  const lamports = (pubkey: PublicKey) => svm.getBalance(key(pubkey)) ?? 0n;
  const account = (pubkey: PublicKey, owner: PublicKey) => {
    const result = svm.getAccount(key(pubkey));
    assert.ok(result.exists, `Missing account ${pubkey.toBase58()}`);
    assert.equal(result.programAddress, key(owner));
    return result.data;
  };
  const balance = (pubkey: PublicKey) => AccountLayout.decode(account(pubkey, TOKEN_PROGRAM_ID)).amount;
  const supply = (pubkey: PublicKey) => MintLayout.decode(account(pubkey, TOKEN_PROGRAM_ID)).supply;

  function send(
    payer: Keypair, instructions: TransactionInstruction[],
    failure?: { name: string; index: number },
  ) {
    const accounts = [...new Map([payer.publicKey, ...instructions.flatMap(i => i.keys
      .filter(meta => meta.isWritable).map(meta => meta.pubkey))].map(k => [key(k), k])).values()];
    const totalLamports = () => accounts.reduce((sum, k) => sum + lamports(k), 0n);
    const before = totalLamports();
    const stateBefore = failure && accounts.filter(k => !k.equals(payer.publicKey)).map(k => svm.getAccount(key(k)));
    const payerBefore = lamports(payer.publicKey);
    svm.expireBlockhash();
    const transaction = buildTransaction(payer.publicKey, {
      blockhash: svm.latestBlockhash(), lastValidBlockHeight: 0,
    }, instructions);
    transaction.sign(payer);
    const result = svm.sendTransaction(getTransactionDecoder().decode(transaction.serialize()));
    if (failure) {
      assert.ok(result instanceof FailedTransactionMetadata, `Expected ${failure.name}`);
      const error = result.err();
      assert.ok(typeof error === "object" && "err" in error && "index" in error, result.meta().prettyLogs());
      assert.equal(error.index, failure.index, result.meta().prettyLogs());
      const cause = error.err();
      assert.ok(typeof cause === "object" && "code" in cause, result.meta().prettyLogs());
      const expected = idl.errors?.find(e => e.name === failure.name);
      assert.ok(expected, `Unknown IDL error ${failure.name}`);
      assert.equal(cause.code, expected.code, result.meta().prettyLogs());
      assert.deepEqual(accounts.filter(k => !k.equals(payer.publicKey)).map(k => svm.getAccount(key(k))), stateBefore);
      assert.equal(lamports(payer.publicKey), payerBefore - fee);
    } else {
      assert.ok(!(result instanceof FailedTransactionMetadata),
        result instanceof FailedTransactionMetadata ? result.meta().prettyLogs() : undefined);
      for (const instruction of instructions.filter(i => i.programId.equals(programId))) {
        const entry = idl.instructions.find(i => instruction.data.subarray(0, 8).equals(Buffer.from(i.discriminator)));
        assert.ok(entry);
        executed.add(entry.name);
      }
    }
    assert.equal(totalLamports(), before - fee, "lamports must balance after the transaction fee and account rent");
  }

  const creator = Keypair.generate();
  const trader = Keypair.generate();
  const creatorKey = creator.publicKey;
  const traderKey = trader.publicKey;
  for (const signer of [creator, trader]) {
    const funds = 10_000_000_000n;
    const result = svm.airdrop(key(signer.publicKey), toLamports(funds));
    assert.ok(result && !(result instanceof FailedTransactionMetadata));
    assert.equal(lamports(signer.publicKey), funds);
  }
  const clock = svm.getClock();
  clock.unixTimestamp = expiry - 1n;
  svm.setClock(clock);
  const config = addresses.config().address;
  const collateralMint = addresses.testMint().address;
  send(creator, [ix.buildInitializeConfig(creatorKey)]);
  const configState = decodeConfig(account(config, programId));
  assert.ok(configState.test_mint.equals(collateralMint));
  assert.equal(configState.bump, addresses.config().bump);
  assert.equal(supply(collateralMint), 0n);
  const faucetAmount = 50_000_000n;
  for (const signer of [creator, trader]) {
    const user = signer.publicKey;
    const before = supply(collateralMint);
    send(signer, [buildCreateUserAta(user, user, collateralMint), ix.buildFaucet(user, faucetAmount)]);
    assert.equal(balance(deriveAta(user, collateralMint)), faucetAmount);
    assert.equal(supply(collateralMint), before + faucetAmount);
  }
  const creatorCollateral = deriveAta(creatorKey, collateralMint);
  const traderCollateral = deriveAta(traderKey, collateralMint);

  function initializeGroup(id: bigint) {
    const group = addresses.group(creatorKey, id).address;
    const proof = buildScenarioProof(group, expiry, [{ ...observation, price: 50n }, observation], 1);
    const read = () => ({ address: group, state: decodeGroup(account(group, programId)) });
    const lp = addresses.lpMint(group).address;
    const vault = addresses.vault(group);
    const creatorLp = deriveAta(creatorKey, lp);
    send(creator, [ix.buildInitializeGroup(creatorKey, {
      group_id: id, asset_label: "SORS", b, fee_bps: feeBps, strikes, expiry,
      root: proof.root, depth: proof.depth, leaf_index: proof.leafIndex,
    })]);
    const { state } = read();
    assert.equal(state.status, "Funding");
    assert.equal(state.group_id, id);
    assert.equal(state.expiry, expiry);
    assert.equal(state.n, n);
    assert.deepEqual(Buffer.from(state.root), Buffer.from(proof.root));
    assert.equal(balance(vault), 0n);
    assert.equal(supply(lp), 0n);
    assert.equal(state.atom_init_mask, 0);
    const deposit = (amount: bigint) => {
      const before = lpBalances();
      send(creator, [ix.buildLpDeposit(group, creatorKey, amount)]);
      assertLpDelta(before, amount, amount);
    };
    const lpBalances = () => [balance(creatorCollateral), balance(vault), balance(creatorLp), supply(lp)];
    const assertLpDelta = (before: bigint[], vaultDelta: bigint, shareDelta: bigint) => {
      const [cash, locked, userShares, outstanding] = before;
      assert.deepEqual(lpBalances(), [cash - vaultDelta, locked + vaultDelta, userShares + shareDelta, outstanding + shareDelta]);
    };
    send(creator, [buildCreateUserAta(creatorKey, creatorKey, lp)]);
    return { group, proof, read, lp, vault, creatorLp, deposit, lpBalances, assertLpDelta };
  }

  const expiredFunding = initializeGroup(1n);
  const creatorCanceled = initializeGroup(2n);
  expiredFunding.deposit(90_000n);
  creatorCanceled.deposit(80_000n);
  send(trader, [ix.buildCancelGroup(expiredFunding.group, traderKey)], { name: "InvalidAuthority", index: 0 });
  send(creator, [ix.buildCancelGroup(creatorCanceled.group, creatorKey)]);
  assert.equal(creatorCanceled.read().state.status, "Canceled");

  const market = initializeGroup(9_007_199_254_740_993n);
  const { group, proof, read, lp, vault, creatorLp } = market;
  const mints = Array.from({ length: n }, (_, i) => addresses.atomMint(group, i).address);
  for (const [i, mint] of mints.entries()) {
    send(creator, [ix.buildInitializeAtom(read(), creatorKey, i)]);
    assert.equal(read().state.atom_init_mask, (1 << (i + 1)) - 1);
    assert.equal(supply(mint), 0n);
  }
  const claims = mints.map(mint => deriveAta(traderKey, mint));
  send(trader, mints.map(mint => buildCreateUserAta(traderKey, traderKey, mint)));
  const initialFunding = reserveBound(b, n) + 1_000_000n;
  market.deposit(initialFunding);
  const fundingBefore = market.lpBalances();
  const withdrawal = 250_000n;
  send(creator, [ix.buildLpWithdrawFunding(group, creatorKey, withdrawal, withdrawal + 1n)],
    { name: "SlippageExceeded", index: 0 });
  send(creator, [ix.buildLpWithdrawFunding(group, creatorKey, withdrawal, withdrawal)]);
  market.assertLpDelta(fundingBefore, -withdrawal, -withdrawal);
  send(creator, [ix.buildOpenGroup(group, creatorKey)]);
  assert.equal(read().state.status, "Open");
  assert.equal(balance(vault), initialFunding - withdrawal);

  const tradingBalances = () => [balance(traderCollateral), balance(vault), ...claims.map(balance), ...mints.map(supply)];
  function assertTradeDelta(before: bigint[], cash: bigint, deltas: bigint[]) {
    assert.deepEqual(tradingBalances(), before.map((v, i) => i === 0 ? v - cash
      : i === 1 ? v + cash : v + deltas[(i - 2) % n]));
  }
  const completeSet = (delta: bigint) => {
    const before = tradingBalances();
    const current = read();
    send(trader, [delta > 0n ? ix.buildSplit(current, traderKey, delta) : ix.buildMerge(current, traderKey, -delta)]);
    assertTradeDelta(before, delta, mints.map(() => delta));
    assert.deepEqual(read().state.q, current.state.q);
    assert.deepEqual(read().state.l.slice(0, n), current.state.l.slice(0, n).map(l => l + delta));
  };
  completeSet(800_000n);
  completeSet(-100_000n);

  const mask = 0b100;
  const amount = 500_000n;
  const quote = (side: Side, quantity: bigint) => {
    const { q, l } = read().state;
    return quoteTrade(q.slice(0, n), l.slice(0, n), b, feeBps, mask, quantity, side);
  };
  const initialQuote = quote("buy", amount);
  assert.ok(quoteTrade(initialQuote.qNext.slice(0, n), initialQuote.lNext.slice(0, n),
    b, feeBps, mask, amount, "buy").cash > initialQuote.cash);
  const stale = ix.buildBuy(read(), traderKey, mask, amount);
  send(trader, [stale, stale], { name: "SlippageExceeded", index: 1 });
  for (const side of ["buy", "sell"] as const) {
    const quantity = side === "buy" ? amount : 200_000n;
    const current = read();
    const expected = quote(side, quantity);
    const sign = side === "buy" ? 1n : -1n;
    const before = tradingBalances();
    send(trader, [side === "buy" ? ix.buildBuy(current, traderKey, mask, quantity)
      : ix.buildSell(current, traderKey, mask, quantity)]);
    assert.ok(expected.fee > 0n);
    assertTradeDelta(before, expected.cash * sign, mints.map((_, i) => (mask & (1 << i)) ? quantity * sign : 0n));
    assert.deepEqual(read().state.q, expected.qNext);
    assert.deepEqual(read().state.l, expected.lNext);
  }

  const wrapperMask = 0b101;
  const selected = [0, 2];
  const wrapper = addresses.wrapper(group, wrapperMask).address;
  const wrapperMint = addresses.wrapperMint(group, wrapperMask).address;
  const wrapperClaim = deriveAta(traderKey, wrapperMint);
  const escrows = selected.map(i => addresses.escrow(group, wrapperMask, i));
  const wrapperState = () => decodeWrapper(account(wrapper, programId));
  send(trader, [ix.buildInitializeWrapper(read(), traderKey, wrapperMask)]);
  assert.ok(wrapperState().group.equals(group));
  assert.equal(wrapperState().mask, wrapperMask);
  assert.equal(wrapperState().active, false);
  assert.equal(wrapperState().escrow_init_mask, 0);
  assert.equal(supply(wrapperMint), 0n);
  for (const i of selected) send(trader, [ix.buildInitializeWrapperEscrow(read(), traderKey, wrapperMask, i)]);
  assert.deepEqual(escrows.map(balance), [0n, 0n]);
  assert.equal(wrapperState().escrow_init_mask, wrapperMask);
  send(trader, [ix.buildActivateWrapper(read(), traderKey, wrapperMask)]);
  assert.equal(wrapperState().active, true);
  send(trader, [buildCreateUserAta(traderKey, traderKey, wrapperMint)]);
  for (const delta of [400_000n, -150_000n]) {
    const before = tradingBalances();
    const wrapperBefore = [balance(wrapperClaim), supply(wrapperMint), ...escrows.map(balance)];
    const { state } = read();
    send(trader, [delta > 0n ? ix.buildWrap(read(), traderKey, wrapperMask, delta)
      : ix.buildUnwrap(read(), traderKey, wrapperMask, -delta)]);
    assert.deepEqual(tradingBalances(), before.map((v, i) => selected.includes(i - 2) ? v - delta : v));
    assert.deepEqual([balance(wrapperClaim), supply(wrapperMint), ...escrows.map(balance)], wrapperBefore.map(v => v + delta));
    assert.deepEqual(read().state, state);
  }

  send(trader, [ix.buildFreeze(group, traderKey)], { name: "NotExpired", index: 0 });
  clock.unixTimestamp = expiry;
  svm.setClock(clock);
  send(trader, [ix.buildCancelGroup(expiredFunding.group, traderKey)]);
  assert.equal(expiredFunding.read().state.status, "Canceled");
  for (const canceled of [creatorCanceled, expiredFunding]) {
    const shares = balance(canceled.creatorLp);
    const payout = quoteLpExit(balance(canceled.vault), 0n, supply(canceled.lp), shares);
    const before = canceled.lpBalances();
    send(creator, [ix.buildLpExit(canceled.read(), creatorKey, shares, payout)]);
    canceled.assertLpDelta(before, -payout, -shares);
    assert.equal(balance(canceled.vault), 0n);
    assert.equal(supply(canceled.lp), 0n);
  }
  const frozenBalances = tradingBalances();
  send(trader, [ix.buildFreeze(group, traderKey)]);
  assert.equal(read().state.status, "Frozen");
  assert.deepEqual(tradingBalances(), frozenBalances);
  const resolve = ix.buildResolve(read(), traderKey, observation, proof.siblings);
  const badProof = Uint8Array.from(proof.siblings[0]);
  badProof[0] ^= 1;
  assert.throws(() => ix.buildResolve(read(), traderKey, observation, [badProof]), { message: "InvalidProof" });
  const malformed = ix.buildResolve(read(), traderKey, observation, proof.siblings);
  malformed.data[malformed.data.length - 1] ^= 1;
  send(trader, [malformed], { name: "InvalidProof", index: 0 });
  send(trader, [resolve]);
  const winner = winnerIndex(strikes, observation.price);
  const settled = read();
  assert.equal(settled.state.status, "Resolved");
  assert.equal(settled.state.winner, winner);
  assert.equal(settled.state.terminal_price, observation.price);
  assert.deepEqual(tradingBalances(), frozenBalances);
  const redemption = 300_000n;
  send(trader, [ix.buildRedeem(settled, traderKey, redemption)]);
  assertTradeDelta(frozenBalances, -redemption, mints.map((_, i) => i === winner ? -redemption : 0n));
  assert.deepEqual(read().state.l.slice(0, n), settled.state.l.slice(0, n).map((l, i) => i === winner ? l - redemption : l));

  const winningSupply = supply(mints[winner]);
  assert.ok(winningSupply > 0n);
  const allShares = balance(creatorLp);
  const partial = allShares / 3n;
  for (const shares of [partial, allShares - partial]) {
    const payout = quoteLpExit(balance(vault), winningSupply, supply(lp), shares);
    assert.ok(payout > 0n);
    const before = market.lpBalances();
    if (shares === partial) {
      send(creator, [ix.buildLpExit(read(), creatorKey, shares, payout + 1n)], { name: "SlippageExceeded", index: 0 });
    }
    send(creator, [ix.buildLpExit(read(), creatorKey, shares, payout)]);
    market.assertLpDelta(before, -payout, -shares);
    assert.equal(supply(mints[winner]), winningSupply);
  }
  assert.equal(balance(vault), winningSupply);
  assert.equal(supply(lp), 0n);
  assert.deepEqual([...executed].sort(), idl.instructions.map(i => i.name).sort());
});
