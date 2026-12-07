import assert from "node:assert/strict";
import test from "node:test";
import { BN, BorshCoder } from "@anchor-lang/core";
import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { Connection, Keypair, PublicKey, SolanaJSONRPCError, SystemProgram } from "@solana/web3.js";
import {
  buildCreateUserAta, buildScenarioProof, buildTransaction, connectSors, decodeConfig, decodeGroup, decodeSorsAccount,
  decodeWrapper, deriveAta, deriveGroup, DEVNET_GENESIS_HASH, getSorsIdl, resolveNetwork,
  SorsAddresses, SorsInstructions, SORS_PROGRAM_ID, tradeSlippageLimit, verifyNetwork,
} from "../src/index.ts";
import type { Group, LocatedGroup, NetworkConfig } from "../src/index.ts";

const creator = Keypair.fromSeed(new Uint8Array(32).fill(1)).publicKey;
const user = Keypair.fromSeed(new Uint8Array(32).fill(2)).publicKey;
const id = 9_007_199_254_740_993n;
const idl = getSorsIdl();
const coder = new BorshCoder(idl);
const addresses = new SorsAddresses();
const instructions = new SorsInstructions();
const groupPda = addresses.group(creator, id);
const configPda = addresses.config();
const testMint = addresses.testMint();
const wrapperPda = addresses.wrapper(groupPda.address, 0b1010);
const lpMint = addresses.lpMint(groupPda.address);
const observation = { price: 200n, nonce: new Uint8Array(32).fill(41) };
const proof = buildScenarioProof(groupPda.address, -2n, [observation], 0);
const zeros = Array<bigint>(8).fill(0n);
const state: Group = {
  version: 1, bump: groupPda.bump, status: "Open", n: 4, fee_bps: 20, depth: proof.depth,
  atom_init_mask: 15, lp_mint_bump: lpMint.bump, atom_mint_bumps: Array(8).fill(0),
  asset_label_len: 3, asset_label: [83, 79, 76, ...Array(9).fill(0)], creator, group_id: id,
  expiry: -2n, strikes: [100n, 200n, 300n, 0n, 0n, 0n, 0n], b: 4_000_000n, root: proof.root,
  leaf_index: proof.leafIndex, q: zeros, l: zeros, winner: null, terminal_price: null,
};
const group: LocatedGroup = { address: groupPda.address, state };
const afterBuy: LocatedGroup = {
  ...group, state: { ...state, q: [1_000_000n, ...zeros.slice(1)], l: [1_000_000n, ...zeros.slice(1)] },
};
const resolved: LocatedGroup = {
  ...group, state: { ...state, status: "Resolved", winner: 1, terminal_price: observation.price },
};

test("generated IDL preserves published errors and omits the retired stub", () => {
  const namesByCode = new Map(idl.errors?.map(error => [error.code, error.name]));
  assert.equal(namesByCode.get(6028), "SlippageExceeded");
  assert.equal(namesByCode.get(6029), "ZeroQuote");
  assert.equal(namesByCode.get(6030), "ZeroPayout");
  assert.equal(namesByCode.get(6031), "AlreadyResolved");
  assert.equal(namesByCode.get(6032), "NotWinningOutcome");
  assert.equal(namesByCode.has(6033), false);
});

test("canonical PDAs use exact LE seeds and only legacy SPL ATAs", () => {
  const pda = (...seeds: Uint8Array[]) => PublicKey.findProgramAddressSync(seeds, SORS_PROGRAM_ID)[0];
  const groupKey = pda(Buffer.from("group"), creator.toBytes(), Buffer.from("0100000000002000", "hex"));
  assert.deepEqual(deriveGroup(creator, id).address, groupKey);
  assert.deepEqual(configPda.address, pda(Buffer.from("config")));
  assert.deepEqual(testMint.address, pda(Buffer.from("test-mint")));
  assert.deepEqual(lpMint.address, pda(Buffer.from("lp-mint"), groupKey.toBytes()));
  assert.deepEqual(wrapperPda.address, pda(Buffer.from("wrapper"), groupKey.toBytes(), Uint8Array.of(10, 0)));
  assert.deepEqual(addresses.wrapperMint(groupKey, 10).address,
    pda(Buffer.from("wrap-mint"), groupKey.toBytes(), Uint8Array.of(10, 0)));
  const atom = pda(Buffer.from("atom-mint"), groupKey.toBytes(), Uint8Array.of(3));
  assert.deepEqual(addresses.atomMint(groupKey, 3).address, atom);
  const ata = (owner: PublicKey, mint: PublicKey) => PublicKey.findProgramAddressSync(
    [owner.toBytes(), TOKEN_PROGRAM_ID.toBytes(), mint.toBytes()], ASSOCIATED_TOKEN_PROGRAM_ID,
  )[0];
  assert.deepEqual(addresses.vault(groupKey), ata(groupKey, testMint.address));
  assert.deepEqual(addresses.escrow(groupKey, 10, 3), ata(wrapperPda.address, atom));
  assert.deepEqual(deriveAta(user, atom), ata(user, atom));
  const setup = buildCreateUserAta(creator, user, atom);
  assert.deepEqual(setup.programId, ASSOCIATED_TOKEN_PROGRAM_ID);
  assert.deepEqual(setup.keys.map(k => k.pubkey), [creator, ata(user, atom), user, atom, SystemProgram.programId, TOKEN_PROGRAM_ID]);
  assert.deepEqual(setup.data, Buffer.of(1));
  assert.throws(() => addresses.group(creator, 2n ** 64n), RangeError);
});

test("decode all Anchor accounts without retaining BN or rounding wide integers", async () => {
  const config = { version: 1, bump: configPda.bump, test_mint_bump: testMint.bump, test_mint: testMint.address };
  const wrapper = {
    version: 1, bump: wrapperPda.bump, mint_bump: addresses.wrapperMint(group.address, 10).bump,
    active: true, mask: 10, escrow_init_mask: 10, group: group.address,
  };
  const big = 18_446_744_073_709_551_615n;
  const int = (v: bigint) => new BN(v.toString());
  const groupState = { ...resolved.state, terminal_price: big, q: [-27n, ...zeros.slice(1)] };
  const data = await coder.accounts.encode("Group", {
    ...groupState, status: { Resolved: {} }, group_id: int(id), expiry: int(state.expiry),
    strikes: state.strikes.map(int), b: int(state.b), root: Array.from(state.root),
    q: groupState.q.map(int), l: groupState.l.map(int), terminal_price: int(big),
  });
  const configData = await coder.accounts.encode("Config", config);
  const wrapperData = await coder.accounts.encode("Wrapper", wrapper);
  assert.deepEqual(decodeConfig(configData), config);
  assert.deepEqual(decodeGroup(data), groupState);
  assert.deepEqual(decodeWrapper(wrapperData), wrapper);

  const info = { data, owner: SORS_PROGRAM_ID, executable: false, lamports: 1 };
  assert.deepEqual(decodeSorsAccount("Group", group.address, info).state, groupState);
  assert.deepEqual(decodeSorsAccount("Config", configPda.address, { ...info, data: configData }).state, config);
  assert.deepEqual(decodeSorsAccount("Wrapper", wrapperPda.address, { ...info, data: wrapperData }).state, wrapper);
  assert.throws(() => decodeSorsAccount("Group", group.address, { ...info, owner: TOKEN_PROGRAM_ID }), /Invalid account owner/);
  assert.throws(() => decodeSorsAccount("Group", group.address, { ...info, executable: true }), /Invalid account owner/);
  assert.throws(() => decodeSorsAccount("Group", user, info), /Invalid account PDA/);
  assert.throws(() => decodeGroup(wrapperData), /discriminator/i);
});

test("all 21 builders match committed IDL discriminator/account order and flags", () => {
  const g = group.address;
  const c = configPda.address;
  const v = addresses.vault(g);
  const t = TOKEN_PROGRAM_ID;
  const a = ASSOCIATED_TOKEN_PROGRAM_ID;
  const s = SystemProgram.programId;
  const tm = testMint.address;
  const uca = deriveAta(user, tm);
  const lm = lpMint.address;
  const ula = deriveAta(user, lm);
  const w = wrapperPda.address;
  const wm = addresses.wrapperMint(g, 10).address;
  const uwa = deriveAta(user, wm);
  const m0 = addresses.atomMint(g, 0).address;
  const m1 = addresses.atomMint(g, 1).address;
  const e1 = addresses.escrow(g, 10, 1);
  const common = [user, c, g, v, uca, t];
  const args = {
    group_id: id, asset_label: "SOL", expiry: state.expiry, strikes: state.strikes.slice(0, 3),
    b: state.b, fee_bps: state.fee_bps, root: proof.root, depth: proof.depth, leaf_index: proof.leafIndex,
  };
  const cases = {
    initialize_config: [instructions.buildInitializeConfig(user), [user, c, tm, t, s]],
    faucet: [instructions.buildFaucet(user, 1n), [user, c, tm, uca, t]],
    initialize_group: [instructions.buildInitializeGroup(creator, args), [creator, c, tm, g, v, lm, t, a, s]],
    initialize_atom: [instructions.buildInitializeAtom(group, creator, 0), [creator, g, m0, t, s]],
    lp_deposit: [instructions.buildLpDeposit(g, user, 1n), [user, c, g, v, lm, uca, ula, t]],
    lp_withdraw_funding: [instructions.buildLpWithdrawFunding(g, user, 1n), [user, c, g, v, lm, uca, ula, t]],
    open_group: [instructions.buildOpenGroup(g, creator), [creator, c, g, v, lm]],
    cancel_group: [instructions.buildCancelGroup(g, user), [user, g]],
    split: [instructions.buildSplit(group, user, 1n), common],
    merge: [instructions.buildMerge(group, user, 1n), common],
    buy: [instructions.buildBuy(group, user, 1, 1_000_000n, 100), common],
    sell: [instructions.buildSell(afterBuy, user, 1, 1_000_000n, 100), common],
    initialize_wrapper: [instructions.buildInitializeWrapper(group, user, 10), [user, g, w, wm, t, s]],
    initialize_wrapper_escrow: [instructions.buildInitializeWrapperEscrow(group, user, 10, 1), [user, g, w, m1, e1, t, a, s]],
    activate_wrapper: [instructions.buildActivateWrapper(group, user, 10), [user, g, w]],
    wrap: [instructions.buildWrap(group, user, 10, 1n), [user, g, w, wm, uwa, t]],
    unwrap: [instructions.buildUnwrap(group, user, 10, 1n), [user, g, w, wm, uwa, t]],
    freeze: [instructions.buildFreeze(g, user), [user, g]],
    resolve: [instructions.buildResolve(group, user, observation, proof.siblings), [user, c, g, v, m1]],
    redeem: [instructions.buildRedeem(resolved, user, 1n), [user, c, g, v, m1, deriveAta(user, m1), uca, t]],
    lp_exit: [instructions.buildLpExit(resolved, user, 1n, 0n), [user, c, g, v, lm, ula, uca, m1, t]],
  } as const;
  assert.equal(Object.keys(cases).length, idl.instructions.length);
  for (const [name, [ix, fixed]] of Object.entries(cases)) {
    const spec = idl.instructions.find(i => i.name === name);
    assert.ok(spec, name);
    assert.equal(fixed.length, spec.accounts.length, name);
    assert.deepEqual(ix.programId, SORS_PROGRAM_ID, name);
    assert.deepEqual(ix.data.subarray(0, 8), Buffer.from(spec.discriminator), name);
    assert.equal(coder.instruction.decode(ix.data)?.name, name);
    assert.deepEqual(ix.keys.slice(0, fixed.length), spec.accounts.map((account, i) => ({
      pubkey: fixed[i], isSigner: "signer" in account, isWritable: "writable" in account,
    })), name);
    if (!["split", "merge", "buy", "sell", "activate_wrapper", "wrap", "unwrap"].includes(name)) {
      assert.equal(ix.keys.length, fixed.length, name);
    }
  }
  assert.equal(cases.initialize_group[0].data.readBigUInt64LE(8), id);
  assert.equal(cases.buy[0].data.readBigUInt64LE(18), 347_882n);
  assert.equal(cases.sell[0].data.readBigUInt64LE(18), 339_632n);

  const canceled = { ...group, state: { ...state, status: "Canceled" as const } };
  const optional = instructions.buildLpExit(canceled, user, 1n, 0n).keys[7];
  assert.deepEqual(optional, { pubkey: SORS_PROGRAM_ID, isSigner: false, isWritable: false });
});

test("remaining accounts are canonical ascending pairs/triples with correct mutability", () => {
  const atom = (i: number) => addresses.atomMint(group.address, i).address;
  const escrow = (i: number) => addresses.escrow(group.address, 10, i);
  const meta = (pubkey: PublicKey, isWritable: boolean) => ({ pubkey, isWritable, isSigner: false });
  const pairs = (indices: number[]) => indices.flatMap(i => [meta(atom(i), true), meta(deriveAta(user, atom(i)), true)]);
  for (const ix of [instructions.buildSplit(group, user, 1n), instructions.buildMerge(group, user, 1n)]) {
    assert.deepEqual(ix.keys.slice(6), pairs([0, 1, 2, 3]));
  }
  const fromSplit = { ...group, state: { ...state, l: zeros.map(() => 1_000_000n) } };
  for (const ix of [instructions.buildBuy(group, user, 10, 1_000_000n), instructions.buildSell(fromSplit, user, 10, 1_000_000n)]) {
    assert.deepEqual(ix.keys.slice(6), pairs([1, 3]));
  }
  for (const ix of [instructions.buildWrap(group, user, 10, 1n), instructions.buildUnwrap(group, user, 10, 1n)]) {
    assert.deepEqual(ix.keys.slice(6), [1, 3].flatMap(i => [
      meta(atom(i), false), meta(deriveAta(user, atom(i)), true), meta(escrow(i), true),
    ]));
  }
  assert.deepEqual(instructions.buildActivateWrapper(group, user, 10).keys.slice(3),
    [1, 3].flatMap(i => [meta(atom(i), false), meta(escrow(i), false)]));
  assert.throws(() => instructions.buildActivateWrapper(group, atom(1), 10), /Duplicate remaining account/);
  assert.throws(() => instructions.buildFreeze(group.address, group.address), /Duplicate named account/);
});

test("builders reject invalid amounts, wrapper selection, slippage and settlement proofs", () => {
  assert.throws(() => instructions.buildFaucet(user, 1_000_000_001n), RangeError);
  assert.throws(() => instructions.buildLpDeposit(group.address, user, 0n), RangeError);
  assert.throws(() => instructions.buildInitializeWrapperEscrow(group, user, 10, 0), /index/);
  assert.throws(() => instructions.buildInitializeWrapper(group, user, 15), { name: "InvalidMask" });
  assert.throws(() => instructions.buildBuy(group, user, 1, 1_000n, 10_001), RangeError);
  assert.throws(() => tradeSlippageLimit({ side: "sell", cash: 1n }, 10_000), RangeError);
  assert.throws(() => instructions.buildResolve(group, user, { ...observation, price: 201n }, []), /InvalidProof/);
  assert.throws(() => instructions.buildResolve(group, user, observation, [new Uint8Array(32)]), /InvalidProof/);
  assert.throws(() => instructions.buildRedeem(group, user, 1n), /not resolved/);
});

test("offline transaction keeps widest wrapper operation atomic within legacy packet cap", () => {
  const account = { ...group, state: { n: 8 } };
  const ix = instructions.buildWrap(account, user, 0b11111110, 1n);
  const tx = buildTransaction(user, { blockhash: PublicKey.default.toBase58(), lastValidBlockHeight: 50 }, [ix]);
  assert.equal(tx.instructions.length, 1);
  assert.equal(ix.keys.length, 6 + 7 * 3);
  assert.ok(tx.serialize({ requireAllSignatures: false }).length <= 1232);
});

test("network configuration fails closed on unsupported URLs or genesis hashes", async () => {
  const rpc = (value: string) => ({ getGenesisHash: async () => value });
  const mainnetGenesis = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
  const localnet = { network: "localnet", expectedGenesisHash: creator.toBase58() } as const;
  const devnet = { network: "devnet" } as const;
  assert.equal(resolveNetwork(localnet).rpcUrl, "http://127.0.0.1:8899/");
  assert.equal(resolveNetwork(devnet).rpcUrl, "https://api.devnet.solana.com/");
  assert.throws(() => resolveNetwork({ network: "mainnet-beta" } as unknown as NetworkConfig), /Unsupported/);
  assert.throws(() => resolveNetwork({ ...localnet, rpcUrl: "https://api.devnet.solana.com" }), /loopback/);
  assert.throws(() => resolveNetwork({ ...devnet, rpcUrl: "http://127.0.0.1:8899" }), /HTTPS/);
  assert.throws(() => resolveNetwork({ network: "localnet" } as NetworkConfig), /genesis hash/);
  assert.throws(() => resolveNetwork({ ...localnet, expectedGenesisHash: " " }), /genesis hash/);
  await verifyNetwork(devnet, rpc(DEVNET_GENESIS_HASH));
  await verifyNetwork(localnet, rpc(localnet.expectedGenesisHash));
  await assert.rejects(verifyNetwork(devnet, rpc(mainnetGenesis)), /genesis hash/);
  await assert.rejects(verifyNetwork(devnet, rpc(localnet.expectedGenesisHash)), /genesis hash/);
  await assert.rejects(verifyNetwork(localnet, rpc(DEVNET_GENESIS_HASH)), /genesis hash/);
  await assert.rejects(verifyNetwork(localnet, rpc(mainnetGenesis)), /genesis hash/);
  await assert.rejects(verifyNetwork({ ...localnet, expectedGenesisHash: mainnetGenesis }, rpc(mainnetGenesis)), /genesis hash/);
});

test("RPC URL errors do not retain credentials, query strings, or fragments", async t => {
  const malformed = "https://fixture-user:fixture-password@[?api-key=fixture-token";
  assert.throws(() => resolveNetwork({ network: "devnet", rpcUrl: malformed }), {
    message: "Invalid Sors RPC URL",
  });
  await assert.rejects(connectSors({
    network: "devnet", rpcUrl: "https://fixture-user:fixture-password@example.invalid/?api-key=fixture-token",
  }), { message: "Sors RPC URLs must not include userinfo" });

  const rpcUrl = "https://example.invalid/rpc?api-key=fixture-token#fixture-fragment";
  const fetch = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, rpcUrl);
    const { id, method } = JSON.parse(String(init.body));
    if (method === "getGenesisHash") return Response.json({ jsonrpc: "2.0", id, result: DEVNET_GENESIS_HASH });
    return Response.json({ jsonrpc: "2.0", id, error: { code: -32000, message: `RPC failure at ${url}` } });
  });
  const { connection } = await connectSors({ network: "devnet", rpcUrl });
  await assert.rejects(connection.getLatestBlockhash(), error => {
    assert.match(String(error), /RPC failure at https:\/\/example\.invalid\/<redacted>/);
    assert.doesNotMatch(String(error), /fixture-token|api-key|fixture-fragment/);
    return true;
  });
  fetch.mock.mockImplementation(async () => {
    throw new Error(`Connection failed for ${rpcUrl}`, { cause: new Error(rpcUrl) });
  });
  await assert.rejects(connection.getLatestBlockhash(), error => {
    assert.match(String(error), /Connection failed for https:\/\/example\.invalid\/<redacted>/);
    assert.doesNotMatch(String(error), /fixture-token|api-key/);
    return true;
  });
  fetch.mock.mockImplementation(async () => new Response(`Unavailable: ${rpcUrl}`, {
    status: 503, statusText: `Failed for ${rpcUrl}`,
  }));
  await assert.rejects(connection.getLatestBlockhash(), error => {
    assert.match(String(error), /503 Failed for https:\/\/example\.invalid\/<redacted>/);
    assert.doesNotMatch(String(error), /fixture-token|api-key/);
    return true;
  });
});

test("sendTransaction retains numeric JSON-RPC errors after redacting their messages and logs", async t => {
  const rpcUrl = "https://example.invalid/rpc?api-key=fixture-token";
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const { id, method } = JSON.parse(String(init.body));
    if (method === "getGenesisHash") return Response.json({ jsonrpc: "2.0", id, result: DEVNET_GENESIS_HASH });
    assert.equal(method, "sendTransaction");
    return Response.json({
      jsonrpc: "2.0", id, error: { code: -32002, message: rpcUrl, data: { logs: [rpcUrl] } },
    });
  });
  const { connection } = await connectSors({ network: "devnet", rpcUrl });
  await assert.rejects(connection.sendEncodedTransaction("AA=="), (error: unknown) => {
    assert(error instanceof SolanaJSONRPCError);
    assert.equal(error.code, -32002);
    assert.equal(error.message, "https://example.invalid/<redacted>");
    assert.deepEqual(error.data.logs, ["https://example.invalid/<redacted>"]);
    return true;
  });
  fetch.mock.mockImplementation(async (_url: string, init: RequestInit) =>
    Response.json({ jsonrpc: "2.0", id: JSON.parse(String(init.body)).id, error: { code: -32002, message: "Unavailable" } }, { status: 503 }));
  await assert.rejects(connection.sendEncodedTransaction("AA=="), (error: unknown) => {
    assert(!(error instanceof SolanaJSONRPCError));
    assert.match(String(error), /503/);
    return true;
  });
});

test("RPC errors redact credentials embedded in the endpoint path", async t => {
  const rpcUrl = "https://example.invalid:8443/v1/fixture-path-key/";
  t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.equal(url, rpcUrl);
    throw new Error(`Connection failed for ${url}`);
  });
  await assert.rejects(connectSors({ network: "devnet", rpcUrl }), error => {
    assert.doesNotMatch(String(error), /fixture-path-key/);
    assert.match(String(error), /Connection failed for https:\/\/example\.invalid:8443\/<redacted>$/);
    return true;
  });
});

test("an opt-in read transport is redacted and is not used for sends", async t => {
  const rpcUrl = "https://example.invalid/rpc?api-key=fixture-token";
  const write = t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    const { id, method } = JSON.parse(String(init?.body));
    assert.equal(method, "sendTransaction");
    return Response.json({ jsonrpc: "2.0", id, error: { code: -32002, message: "Simulation failed" } });
  });
  const { connection, readConnection } = await connectSors({ network: "devnet", rpcUrl }, {
    async readTransport(_input, init) {
      const { id, method } = JSON.parse(String(init?.body));
      if (method === "getGenesisHash") return Response.json({ jsonrpc: "2.0", id, result: DEVNET_GENESIS_HASH });
      return Response.json({ jsonrpc: "2.0", id, error: { code: -32000, message: rpcUrl } });
    },
  });
  await assert.rejects(readConnection.getBalance(SORS_PROGRAM_ID), (error: unknown) => {
    assert.match(String(error), /https:\/\/example\.invalid\/<redacted>/);
    assert.doesNotMatch(String(error), /fixture-token|api-key/);
    return true;
  });
  assert.equal(write.mock.callCount(), 0);
  await assert.rejects(connection.sendEncodedTransaction("AA=="), (error: unknown) =>
    error instanceof SolanaJSONRPCError && error.code === -32002);
  assert.equal(write.mock.callCount(), 1);
});

test("an opt-in transaction transport gets one send attempt and no built-in 429 logs", async t => {
  const log = t.mock.method(console, "error", () => {});
  const calls: string[] = [];
  const { connection } = await connectSors({ network: "devnet" }, {
    readTransport: async (_input, init) => Response.json({
      jsonrpc: "2.0", id: JSON.parse(String(init?.body)).id, result: DEVNET_GENESIS_HASH,
    }),
    transactionTransport: async (_input, init) => {
      const { id, method } = JSON.parse(String(init?.body));
      calls.push(method);
      if (method === "sendTransaction") return new Response("rate limited", { status: 429 });
      return Response.json({ jsonrpc: "2.0", id, result: 123 });
    },
  });
  assert.equal(await connection.getBlockHeight(), 123);
  await assert.rejects(connection.sendEncodedTransaction("AA=="), /429/);
  assert.deepEqual(calls, ["getBlockHeight", "sendTransaction"]);
  assert.equal(log.mock.callCount(), 0);
});

test("Localnet connection rejects an unexpected validator genesis", async t => {
  const config = { network: "localnet", expectedGenesisHash: creator.toBase58() } as const;
  t.mock.method(Connection.prototype, "getGenesisHash", async () => user.toBase58());
  await assert.rejects(connectSors(config), /genesis hash/);
});

test("Localnet genesis mismatch stops preparation before fetching a blockhash", async t => {
  const config = { network: "localnet", expectedGenesisHash: creator.toBase58() } as const;
  let genesis = config.expectedGenesisHash;
  t.mock.method(Connection.prototype, "getGenesisHash", async () => genesis);
  const latest = t.mock.method(Connection.prototype, "getLatestBlockhash", async () => ({
    blockhash: PublicKey.default.toBase58(), lastValidBlockHeight: 50,
  }));
  const connected = await connectSors(config);
  const instruction = SystemProgram.transfer({ fromPubkey: creator, toPubkey: user, lamports: 1 });
  const prepared = await connected.prepareTransaction(creator, [instruction]);
  assert.equal(prepared.recentBlockhash, PublicKey.default.toBase58());
  assert.equal(latest.mock.callCount(), 1);

  genesis = user.toBase58();
  await assert.rejects(connected.prepareTransaction(creator, [instruction]), /genesis hash/);
  assert.equal(latest.mock.callCount(), 1);
});
