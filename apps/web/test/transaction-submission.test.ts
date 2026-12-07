import assert from "node:assert/strict";
import { test } from "node:test";
import { DEVNET_GENESIS_HASH, SORS_PROGRAM_ID } from "@sors/sdk";
import { Keypair, SendTransactionError, SolanaJSONRPCError, SystemProgram, Transaction, type Connection } from "@solana/web3.js";
import bs58 from "bs58";
import { decodeError, WalletRejected } from "../src/lib/errors.ts";
import { connectCluster } from "../src/lib/network-guard.ts";
import { submissionJournal, type PendingSubmission } from "../src/lib/pending-submission.ts";
import { createRpcTransports, type GuardBroadcast } from "../src/lib/read-transport.ts";
import { withSubmissionLock } from "../src/lib/submission-lock.ts";
import { confirmSignature, restoreSubmission, submit } from "../src/lib/transactions.ts";
import { submissionReducer, type Receipt } from "../src/lib/transaction-state.ts";
import type { Protocol } from "../src/protocol";
import { anchorErrorLogs, slippageError } from "./idl-errors.ts";

const cluster = { name: "devnet", endpoint: "https://api.devnet.solana.com" } as const;

function memoryStorage() {
  const values = new Map<string, string>();
  return () => ({
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  });
}

const savedSubmission = {
  signature: bs58.encode(new Uint8Array(64).fill(8)), lastValidBlockHeight: 100,
  action: "split", step: "Program transaction",
} as const;

test("a fallback lock owner broadcasts and clears its signed journal after a wall-clock rollback", async () => {
  const wallet = Keypair.generate();
  const scope = `devnet:${wallet.publicKey.toBase58()}`;
  const journal = submissionJournal(cluster, wallet.publicKey.toBase58(), memoryStorage());
  const instructions = [SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 })];
  const protocol: Pick<Protocol, "build" | "error"> = { build: async () => ({ instructions }), error: String };
  let now = 10_000, sends = 0;
  let stored: unknown;
  let renew!: () => Promise<void>;
  const options = {
    locks: null, now: () => now, token: () => "owner",
    heartbeat(callback: () => Promise<void>) { renew = callback; return () => {}; },
    async compareAndSet<T>(_key: string, update: (current?: unknown) => { next?: unknown; result: T }) {
      const { next, result } = update(stored);
      stored = next;
      return result;
    },
  };
  const foreign = () => withSubmissionLock(scope, async () => assert.fail("A different tab took a live lease"), {
    ...options, token: () => "foreign",
  });
  assert.equal(await withSubmissionLock(scope, async (lock) => {
    assert.equal(await foreign(), false);
    let prepare!: Parameters<GuardBroadcast>[1];
    const guard: GuardBroadcast = (_encoded, beforeFetch) => {
      prepare = async () => {
        const begin = await beforeFetch();
        await lock.run(() => {});
        return begin;
      };
      return () => {};
    };
    const connection = {
      async getGenesisHash() { return DEVNET_GENESIS_HASH; },
      async getLatestBlockhash() { return { blockhash: SystemProgram.programId.toBase58(), lastValidBlockHeight: 100 }; },
      async sendRawTransaction(bytes: Uint8Array) {
        const signature = bs58.encode(Transaction.from(bytes).signature!);
        assert.equal(journal.load()?.signature, signature);
        now = 9_000;
        assert.equal(await foreign(), false);
        (await prepare())();
        sends++;
        assert.equal(await foreign(), false);
        now = 8_000;
        await renew();
        assert.deepEqual(stored, { owner: "owner", expires: 128_000, sequence: 5 });
        return signature;
      },
      async getSignatureStatuses() {
        now = 7_000;
        return { value: [{ confirmationStatus: "confirmed", err: null }] };
      },
    } as unknown as Connection;
    const receipts: Receipt[] = [];
    const confirmed = await submit(connection, cluster, protocol as Protocol, wallet.publicKey, async (bytes) => {
      const transaction = Transaction.from(bytes);
      transaction.sign(wallet);
      return transaction.serialize();
    }, () => true, { action: { kind: "faucet", amount: 1n } }, (receipt) => receipts.push(receipt), {
      load: journal.load,
      reserve: (entry) => lock.run(() => journal.reserve(entry)),
      save: (entry, reservation) => lock.run(() => journal.save(entry, reservation)),
      clear: (signature) => lock.run(() => journal.clear(signature)),
    }, guard);
    assert.equal(confirmed, true);
    assert.equal(receipts.at(-1)?.phase, "Confirmed");
    assert.equal(journal.load(), null);
    now = 6_000;
  }, options), true);
  assert.equal(sends, 1);
  assert.equal(stored, undefined);
});

test("a disconnect during RPC pacing prevents the first broadcast", async () => {
  const wallet = Keypair.generate();
  const journal = submissionJournal(cluster, wallet.publicKey.toBase58(), memoryStorage());
  const instructions = [SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 })];
  const protocol: Pick<Protocol, "build" | "error"> = { build: async () => ({ instructions }), error: (error) => (error as Error).message };
  let now = 0, connected = true, signed = false, sends = 0;
  const transport = createRpcTransports({
    visible: () => true, spacing: 350, now: () => now,
    sleep: async (ms) => {
      now += ms;
      if (signed) connected = false;
    },
    fetch: async (_url, init) => {
      const { id, method } = JSON.parse(String(init?.body));
      if (method === "getGenesisHash") {
        return Response.json({ jsonrpc: "2.0", id, result: DEVNET_GENESIS_HASH });
      }
      if (method === "getLatestBlockhash") {
        return Response.json({ jsonrpc: "2.0", id, result: { context: { slot: 1 },
          value: { blockhash: SystemProgram.programId.toBase58(), lastValidBlockHeight: 100 } } });
      }
      if (method === "sendTransaction") sends++;
      throw new Error(`Unexpected RPC method: ${method}`);
    },
  });
  const { connection } = await connectCluster(cluster, transport.read, transport.transaction);
  const receipts: Receipt[] = [];
  const result = await submit(connection, cluster, protocol as Protocol, wallet.publicKey, async (bytes) => {
    const transaction = Transaction.from(bytes);
    transaction.sign(wallet);
    signed = true;
    return transaction.serialize();
  }, () => connected, { action: { kind: "faucet", amount: 1n } }, (receipt) => receipts.push(receipt), journal, transport.guardBroadcast);
  assert.equal(result, false);
  assert.equal(connected, false);
  assert.equal(sends, 0);
  assert.equal(receipts.at(-1)?.error, "Wallet changed. Transaction was not submitted.");
  assert.equal(receipts.at(-1)?.signature, undefined);
  assert.equal(journal.load(), null);
});

for (const outcome of ["429", "503", "429 then 503", "expired", "dropped", "timeout", "malformed", "gateway error", "RPC rate limit"] as const) {
  test(`signed transport handles ${outcome} without risking a duplicate send`, async (t) => {
    const expires = outcome === "expired";
    const retries = outcome === "429" || outcome === "429 then 503";
    const ambiguous503 = outcome === "503" || outcome === "429 then 503";
    const wallet = Keypair.generate();
    const journal = submissionJournal(cluster, wallet.publicKey.toBase58(), memoryStorage());
    const instructions = [SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 })];
    const protocol: Pick<Protocol, "build" | "error"> = { build: async () => ({ instructions }), error: String };
    const broadcasts: Uint8Array[] = [];
    const phases: Receipt["phase"][] = [];
    let approvals = 0;
    let searchedHistory = false;
    let polled = 0;
    let now = 0;
    const rpc = createRpcTransports({
      visible: () => true, now: () => now, sleep: async (delay) => { now += delay; },
      async fetch(_url, init) {
        const { method, id, params } = JSON.parse(String(init?.body));
        const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
        if (method === "getGenesisHash") return reply(DEVNET_GENESIS_HASH);
        if (method === "getLatestBlockhash") return reply({ context: { slot: 1 },
          value: { blockhash: SystemProgram.programId.toBase58(), lastValidBlockHeight: 100 } });
        if (method === "getBlockHeight") return reply(expires ? 101 : 100);
        if (method === "getSignatureStatuses") {
          assert.deepEqual(params[0], [journal.load()?.signature]);
          polled++;
          searchedHistory ||= Boolean(params[1]?.searchTransactionHistory);
          return reply({ context: { slot: 1 }, value: [expires || (retries && broadcasts.length === 1)
            ? null : { slot: 1, confirmations: 1, err: null, confirmationStatus: "confirmed" }] });
        }
        assert.equal(method, "sendTransaction");
        const bytes = Buffer.from(params[0], "base64");
        broadcasts.push(bytes);
        if (broadcasts.length === 1) {
          if (retries || expires) return new Response("Rate limited", { status: 429 });
          if (outcome === "dropped") throw new TypeError("Failed to fetch");
          if (outcome === "timeout") {
            t.mock.timers.tick(30_000);
            throw new DOMException("Fetch aborted", "AbortError");
          }
          if (outcome === "malformed") return new Response("Malformed response");
          if (outcome === "gateway error") return new Response("Gateway error", { status: 502 });
          if (outcome === "RPC rate limit") return Response.json({ jsonrpc: "2.0", id,
            error: { code: 429, message: "Too many requests" } });
        }
        if (ambiguous503) return new Response("Unavailable", { status: 503 });
        return reply(bs58.encode(Transaction.from(bytes).signature!));
      },
    });
    if (outcome === "timeout") t.mock.timers.enable({ apis: ["setTimeout"] });
    const { connection } = await connectCluster(cluster, rpc.read, rpc.transaction);
    const result = await submit(connection, cluster, protocol as Protocol, wallet.publicKey, async (bytes) => {
      approvals++;
      const transaction = Transaction.from(bytes);
      transaction.sign(wallet);
      return transaction.serialize();
    }, () => true, { action: { kind: "faucet", amount: 1n } }, (receipt) => {
      phases.push(receipt.phase);
      receipt.acknowledge?.();
    }, journal, rpc.guardBroadcast);
    assert.equal(approvals, 1);
    assert.equal(result, !expires);
    assert.equal(phases.at(-1), expires ? "Expired — status unverifiable" : "Confirmed");
    assert.equal(phases.includes("Unconfirmed — submission status unknown"), !expires && (!retries || ambiguous503));
    assert.equal(broadcasts.length, retries ? 2 : 1);
    if (retries) assert.deepEqual(broadcasts[1], broadcasts[0]);
    assert(polled > 0);
    assert.equal(searchedHistory, expires);
    assert.equal(journal.load(), null);
  });
}

for (const change of ["disconnect", "account", "network"] as const) {
  test(`a ${change} change after the first send stops rebroadcast but retains the signature`, async () => {
    const wallet = Keypair.generate();
    const other = Keypair.generate().publicKey;
    const journal = submissionJournal(cluster, wallet.publicKey.toBase58(), memoryStorage());
    const instructions = [SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: other, lamports: 1 })];
    const protocol: Pick<Protocol, "build" | "error"> = { build: async () => ({ instructions }), error: String };
    let current = wallet.publicKey, genesis: string = DEVNET_GENESIS_HASH, connected = true, changed = false;
    let sends = 0, approvals = 0, polls = 0;
    let prepare: Parameters<GuardBroadcast>[1];
    let rejected: Parameters<GuardBroadcast>[2];
    const guard: GuardBroadcast = (_encoded, beforeFetch, onRejected) => {
      prepare = beforeFetch;
      rejected = onRejected;
      return () => {};
    };
    const receipts: Receipt[] = [];
    const connection = {
      async getGenesisHash() { return genesis; },
      async getLatestBlockhash() { return { blockhash: SystemProgram.programId.toBase58(), lastValidBlockHeight: 100 }; },
      async sendRawTransaction() {
        (await prepare())();
        sends++;
        rejected();
        throw new Error("429");
      },
      async getSignatureStatuses([signature]: string[]) {
        assert.equal(signature, journal.load()?.signature);
        polls++;
        return { value: [changed ? { confirmationStatus: "confirmed", err: null } : null] };
      },
      async getBlockHeight() {
        if (change === "disconnect") connected = false;
        if (change === "account") current = other;
        if (change === "network") genesis = "other genesis";
        changed = true;
        return 99;
      },
    } as unknown as Connection;
    const result = await submit(connection, cluster, protocol as Protocol, wallet.publicKey, async (bytes) => {
      approvals++;
      const transaction = Transaction.from(bytes);
      transaction.sign(wallet);
      return transaction.serialize();
    }, () => connected && current.equals(wallet.publicKey), { action: { kind: "faucet", amount: 1n } }, (receipt) => {
      receipts.push(receipt);
      if (receipt.checkStatus) {
        assert.equal(receipt.signature, journal.load()?.signature);
        genesis = DEVNET_GENESIS_HASH;
        receipt.checkStatus();
      }
    }, journal, guard, () => {});
    assert.equal(result, change !== "network");
    assert.equal(sends, 1);
    assert.equal(approvals, 1);
    assert.equal(polls, change === "network" ? 1 : 2);
    assert.equal(receipts.some((receipt) => receipt.checkStatus), change === "network");
    if (change === "network") {
      assert.equal(receipts.at(-1)?.phase, "Unconfirmed — submission status unknown");
      assert.equal(journal.load()?.signature, receipts.at(-1)?.signature);
    } else {
      assert.equal(receipts.at(-1)?.phase, "Confirmed");
      assert.equal(journal.load(), null);
    }
  });
}

for (const failure of ["read", "write", "read-back"] as const) {
  test(`a journal ${failure} failure prevents signing and broadcasting`, async () => {
    const wallet = Keypair.generate();
    const storage = memoryStorage()();
    let wrote = false;
    const warnings: string[] = [];
    const journal = submissionJournal(cluster, wallet.publicKey.toBase58(), () => ({
      ...storage,
      getItem: (key) => {
        if (failure === "read" || (failure === "read-back" && wrote)) throw new Error("Storage blocked");
        return storage.getItem(key);
      },
      setItem: (key, value) => {
        if (failure === "write") throw new Error("Storage blocked");
        storage.setItem(key, value);
        wrote = true;
      },
    }), (warning) => warnings.push(warning));
    let approvals = 0, sends = 0;
    const connection = {
      async getGenesisHash() { return DEVNET_GENESIS_HASH; },
      async getLatestBlockhash() { return { blockhash: SystemProgram.programId.toBase58(), lastValidBlockHeight: 100 }; },
      async sendRawTransaction() { sends++; throw new Error("Unexpected send"); },
    } as unknown as Connection;
    const instructions = [SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 })];
    const protocol: Pick<Protocol, "build" | "error"> = { build: async () => ({ instructions }), error: (e) => (e as Error).message };
    const receipts: Receipt[] = [];
    assert.equal(await submit(connection, cluster, protocol as Protocol, wallet.publicKey, async (bytes) => {
      approvals++;
      return bytes;
    }, () => true, { action: { kind: "faucet", amount: 1n } }, (receipt) => receipts.push(receipt), journal), false);
    assert.equal(receipts.at(-1)?.error, "Can't save pending transaction.");
    assert.equal(approvals, 0);
    assert.equal(sends, 0);
    assert.deepEqual(warnings, ["storage-unavailable"]);
  });
}

test("a failed journal deletion leaves the signed intent blocked in shared storage", () => {
  const storage = memoryStorage();
  const journal = submissionJournal(cluster, "wallet", () => ({
    ...storage(), removeItem: () => { throw new Error("Storage blocked"); },
  }));
  journal.save(savedSubmission);
  journal.clear("unrelated");
  assert.throws(() => journal.clear(savedSubmission.signature), /Can't clear pending transaction/);
  assert.equal(journal.load()?.signature, savedSubmission.signature);
  const other = submissionJournal(cluster, "wallet", storage);
  assert.throws(() => other.reserve(savedSubmission), /Check the pending transaction/);
});

test("journal restores short base58 signatures by decoded size and rejects malformed signatures", () => {
  const storage = memoryStorage();
  const bytes = new Uint8Array(64);
  bytes[63] = 1;
  const signature = bs58.encode(bytes);
  const setupSignature = bs58.encode(new Uint8Array(64).fill(255));
  assert.equal(signature.length, 64);
  assert.equal(setupSignature.length, 88);
  const pending = { ...savedSubmission, signature, setupSignature };
  const journal = () => submissionJournal(cluster, "wallet", storage);
  journal().save(pending);
  const reloaded = journal();
  assert.equal(reloaded.load()?.signature, signature);
  assert.equal(reloaded.load()?.setupSignature, setupSignature);
  assert.throws(() => reloaded.reserve(savedSubmission), /Check the pending transaction/);
  reloaded.clear(signature);

  const wrongSize = bs58.encode(new Uint8Array(65).fill(8));
  for (const invalid of [{ ...pending, signature: wrongSize }, { ...pending, setupSignature: wrongSize },
    { ...pending, signature: "0" + signature }]) {
    journal().save(invalid);
    const recovery = journal().inspect();
    assert(recovery?.kind === "invalid");
    assert.throws(() => journal().reserve(savedSubmission), /Pending transaction is unverifiable/);
    recovery.acknowledge();
  }
});

for (const invalid of ["not JSON", '{"cluster":"wrong","wallet":"wallet"}']) {
  test(`journal blocks new submissions until invalid data is acknowledged: ${invalid}`, async () => {
    const wallet = Keypair.generate();
    const storage = memoryStorage()();
    const key = `sors:pending:devnet:${wallet.publicKey.toBase58()}`;
    storage.setItem(key, invalid);
    const journal = submissionJournal(cluster, wallet.publicKey.toBase58(), () => storage);
    const recovery = journal.inspect();
    assert(recovery?.kind === "invalid");
    assert.equal(storage.getItem(key), invalid);

    let approvals = 0, sends = 0;
    const instructions = [SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 })];
    const protocol: Pick<Protocol, "build" | "error"> = { build: async () => ({ instructions }), error: (e) => (e as Error).message };
    const connection = {
      async getGenesisHash() { return DEVNET_GENESIS_HASH; },
      async getLatestBlockhash() { return { blockhash: SystemProgram.programId.toBase58(), lastValidBlockHeight: 100 }; },
      async sendRawTransaction() { sends++; throw new Error("Unexpected send"); },
    } as unknown as Connection;
    const receipts: Receipt[] = [];
    assert.equal(await submit(connection, cluster, protocol as Protocol, wallet.publicKey, async (bytes) => {
      approvals++;
      return bytes;
    }, () => true, { action: { kind: "faucet", amount: 1n } }, (receipt) => receipts.push(receipt), journal), false);
    assert.equal(approvals, 0);
    assert.equal(sends, 0);
    assert.equal(receipts.at(-1)?.error, "Pending transaction is unverifiable.");
    assert.equal(storage.getItem(key), invalid);

    recovery.acknowledge();
    assert.equal(storage.getItem(key), null);
    assert.equal(journal.load(), null);
    journal.save(savedSubmission);
    assert.equal(journal.load()?.signature, savedSubmission.signature);
    recovery.acknowledge();
    assert.equal(journal.load()?.signature, savedSubmission.signature);
  });
}

test("journal ignores stored recovery tags and generates its own acknowledgement for malformed records", () => {
  const storage = memoryStorage()();
  const key = "sors:pending:devnet:wallet";
  const record = { ...savedSubmission, cluster: "devnet", wallet: "wallet", kind: "invalid", acknowledge: "not a function" };
  const journal = submissionJournal(cluster, "wallet", () => storage);
  storage.setItem(key, JSON.stringify(record));
  assert.deepEqual(journal.inspect(), { kind: "signed", submission: { ...savedSubmission, setupSignature: undefined } });
  const corrupt = JSON.stringify({ ...record, signature: "broken" });
  storage.setItem(key, corrupt);
  const blocked = submissionJournal(cluster, "wallet", () => ({
    ...storage, removeItem: () => { throw new Error("Storage blocked"); },
  })).inspect();
  assert(blocked?.kind === "invalid");
  assert.throws(() => blocked.acknowledge(), /Can't clear pending transaction/);
  assert.equal(storage.getItem(key), corrupt);
  const recovery = journal.inspect();
  assert(recovery?.kind === "invalid");
  recovery.acknowledge();
  assert.equal(storage.getItem(key), null);
});

test("falls back to recent signature status when the expired transaction history lookup fails", async () => {
  const history: boolean[] = [];
  const confirmed = { confirmationStatus: "confirmed" as const, confirmations: 1, err: null, slot: 12 };
  const status = await confirmSignature({
    async getSignatureStatuses(signatures, config) {
      assert.deepEqual(signatures, ["submitted"]);
      history.push(Boolean(config?.searchTransactionHistory));
      if (config?.searchTransactionHistory) throw new Error("History unavailable");
      return { context: { slot: 12 }, value: [history.length === 1 ? null : confirmed] };
    },
    async getBlockHeight() { return 101; },
  }, "submitted", 100);
  assert.deepEqual(history, [false, true, false]);
  assert.deepEqual(status, confirmed);
});

for (const historyUnavailable of [true, false]) {
  test(`an expired submission stays persisted when history ${historyUnavailable ? "is unavailable" : "returns null until acknowledged"}`, async () => {
    const signature = bs58.encode(new Uint8Array(64).fill(8));
    const pending = { signature, lastValidBlockHeight: 100, action: "split", step: "Program transaction" } as const;
    const journal = submissionJournal(cluster, "wallet", memoryStorage());
    journal.save(pending);
    const connection = {
      async getGenesisHash() { return DEVNET_GENESIS_HASH; },
      async getSignatureStatuses(_signatures: string[], config: { searchTransactionHistory: boolean }) {
        if (historyUnavailable && config.searchTransactionHistory) throw new Error("History unavailable");
        return { value: [null] };
      },
      async getBlockHeight() { return 101; },
    } as unknown as Connection;
    let state = submissionReducer({ locked: false, receipt: null }, { type: "start" });
    let onExpired!: (receipt: Receipt) => void;
    const expired = new Promise<Receipt>((resolve) => { onExpired = resolve; });
    const restored = restoreSubmission(connection, cluster, { error: () => "" }, pending, journal, (receipt) => {
      state = submissionReducer(state, { type: "update", receipt });
      if (receipt.phase === "Expired — status unverifiable" || receipt.checkStatus) onExpired(receipt);
    }, () => {});
    const receipt = await expired;
    assert.equal(receipt.signature, signature);
    assert.equal(journal.load()?.signature, signature);
    if (historyUnavailable) {
      assert.equal(receipt.phase, "Unconfirmed — submission status unknown");
      assert(receipt.checkStatus);
      assert.equal(receipt.acknowledge, undefined);
      assert.throws(() => journal.reserve(pending), /Check the pending transaction/);
      await restored;
      return;
    }
    assert.equal(submissionReducer(state, { type: "release" }).locked, true);
    assert(receipt.acknowledge);
    receipt.acknowledge();
    await restored;
    state = submissionReducer(state, { type: "release" });
    assert.equal(journal.load(), null);
    assert.equal(state.locked, false);
    assert.equal(state.receipt?.phase, "Expired — status unverifiable");
    assert.equal(state.receipt?.acknowledge, undefined);
  });
}

test("a definitive on-chain failure from history still resolves after expiry", async () => {
  const failure = { confirmationStatus: "finalized" as const, confirmations: null, err: { InstructionError: [0, "InvalidArgument"] }, slot: 12 };
  const status = await confirmSignature({
    async getSignatureStatuses(_signatures, config) {
      return { context: { slot: 12 }, value: [config?.searchTransactionHistory ? failure : null] };
    },
    async getBlockHeight() { return 101; },
  }, "submitted", 100);
  assert.deepEqual(status, failure);
});

test("restores a durable pending submission for only its cluster and wallet, then clears it after a status check", async () => {
  const storage = memoryStorage();
  const signature = bs58.encode(new Uint8Array(64).fill(8));
  const pending = { signature, lastValidBlockHeight: 500, action: "split", step: "Program transaction" } as const;
  submissionJournal(cluster, "wallet-a", storage).save(pending);
  const journal = submissionJournal(cluster, "wallet-a", storage);
  assert.equal(journal.load()?.action, pending.action);
  assert.equal(journal.load()?.lastValidBlockHeight, pending.lastValidBlockHeight);
  assert.equal(submissionJournal(cluster, "wallet-b", storage).load(), null);
  assert.equal(submissionJournal({ name: "localnet", endpoint: "http://localhost", expectedGenesisHash: "test" }, "wallet-a", storage).load(), null);
  assert.throws(() => journal.save(pending), /Check the pending transaction/);
  journal.clear("different");
  assert.equal(journal.load()?.signature, signature);
  let attempts = 0;
  const connection = {
    async getGenesisHash() { return DEVNET_GENESIS_HASH; },
    async getBlockHeight() { return 499; },
    async getSignatureStatuses(signatures: string[]) {
      assert.deepEqual(signatures, [signature]);
      if (++attempts === 1) throw new TypeError("Failed to fetch");
      return { value: [{ confirmationStatus: "confirmed", err: null }] };
    },
  } as unknown as Connection;
  let receipt: Receipt | undefined;
  const recover = () => restoreSubmission(connection, cluster, { error: () => "" }, journal.load()!, journal,
    (update) => { receipt = update; }, recover);
  await recover();
  assert.equal(receipt?.signature, signature);
  assert.equal(receipt?.phase, "Unconfirmed — submission status unknown");
  assert.equal(journal.load()?.signature, signature);
  await receipt?.checkStatus?.();
  assert.equal(receipt?.phase, "Confirmed");
  assert.equal(journal.load(), null);
});

test("an unknown receipt keeps its signed transaction after another tab replaces the journal", async () => {
  const wallet = Keypair.generate();
  const storage = memoryStorage();
  const journal = submissionJournal(cluster, wallet.publicKey.toBase58(), storage);
  const otherTab = submissionJournal(cluster, wallet.publicKey.toBase58(), storage);
  const instructions = [SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 })];
  const protocol: Pick<Protocol, "build" | "error"> = { build: async () => ({ instructions }), error: String };
  const queries: string[][] = [];
  const connection = {
    async getGenesisHash() { return DEVNET_GENESIS_HASH; },
    async getLatestBlockhash() { return { blockhash: SystemProgram.programId.toBase58(), lastValidBlockHeight: 100 }; },
    async sendRawTransaction() { throw new TypeError("Failed to fetch"); },
    async getBlockHeight() { return 99; },
    async getSignatureStatuses(signatures: string[]) {
      queries.push(signatures);
      if (queries.length === 1) throw new TypeError("Failed to fetch");
      return { value: [{ confirmationStatus: "confirmed", err: null }] };
    },
  } as unknown as Connection;
  let receipt: Receipt | undefined;
  const update = (next: Receipt) => { receipt = next; };
  const recover = (pending: PendingSubmission) => restoreSubmission(connection, cluster, protocol, pending, journal,
    update, () => { void recover(pending); });
  const submitted = await submit(connection, cluster, protocol as Protocol, wallet.publicKey, async (bytes) => {
    const transaction = Transaction.from(bytes);
    transaction.sign(wallet);
    return transaction.serialize();
  }, () => true, { action: { kind: "faucet", amount: 1n } }, update, journal, undefined, recover);
  assert.equal(submitted, false);
  assert.equal(receipt?.phase, "Unconfirmed — submission status unknown");
  assert(receipt?.signature && receipt.checkStatus);
  const original = receipt.signature;
  const replacement = { ...savedSubmission, signature: bs58.encode(new Uint8Array(64).fill(9)) };
  otherTab.clear(original);
  otherTab.save(replacement);

  await receipt.checkStatus();
  assert.deepEqual(queries, [[original], [original]]);
  assert.equal(receipt.phase, "Confirmed");
  assert.equal(receipt.signature, original);
  assert.equal(otherTab.load()?.signature, replacement.signature);
});

for (const stalled of ["getSignatureStatuses", "getBlockHeight"] as const) {
  test(`a stalled ${stalled} releases the submission lock and keeps status-only recovery`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const wallet = Keypair.generate();
    const journal = submissionJournal(cluster, wallet.publicKey.toBase58(), memoryStorage());
    const instructions = [SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 })];
    const protocol: Pick<Protocol, "build" | "error"> = { build: async () => ({ instructions }), error: String };
    let blocked = true, sends = 0;
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => { started = resolve; });
    const stall = () => { started(); return new Promise<never>(() => {}); };
    const connection = {
      async getGenesisHash() { return DEVNET_GENESIS_HASH; },
      async getLatestBlockhash() { return { blockhash: SystemProgram.programId.toBase58(), lastValidBlockHeight: 100 }; },
      async sendRawTransaction(bytes: Uint8Array) { sends++; return bs58.encode(Transaction.from(bytes).signature!); },
      async getSignatureStatuses(signatures: string[]) {
        assert.deepEqual(signatures, [journal.load()?.signature]);
        if (blocked && stalled === "getSignatureStatuses") return stall();
        return { value: [blocked ? null : { confirmationStatus: "confirmed", err: null }] };
      },
      async getBlockHeight() { return stall(); },
    } as unknown as Connection;
    let state = submissionReducer({ receipt: null, locked: false }, { type: "start" });
    const update = (receipt: Receipt) => { state = submissionReducer(state, { type: "update", receipt }); };
    const recover = (pending: PendingSubmission) => {
      state = submissionReducer(state, { type: "start" });
      return restoreSubmission(connection, cluster, protocol, pending, journal, update, () => recover(pending));
    };
    const result = submit(connection, cluster, protocol as Protocol, wallet.publicKey, async (bytes) => {
      const tx = Transaction.from(bytes);
      tx.sign(wallet);
      return tx.serialize();
    }, () => true, { action: { kind: "faucet", amount: 1n } }, update, journal, undefined, recover);
    await waiting;
    t.mock.timers.tick(15_000);
    if (stalled === "getSignatureStatuses") {
      await Promise.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      t.mock.timers.tick(15_000);
    }
    assert.equal(await result, false);
    state = submissionReducer(state, { type: "release" });
    assert.equal(state.locked, false);
    assert.equal(state.receipt?.phase, "Unconfirmed — status unknown");
    assert.equal(state.receipt?.signature, journal.load()?.signature);
    blocked = false;
    await state.receipt?.checkStatus?.();
    assert.equal(state.receipt?.phase, "Confirmed");
    assert.equal(journal.load(), null);
    assert.equal(sends, 1);
  });
}

for (const outcome of [
  "lost response", "missing acknowledgment", "unparseable response", "RPC rejection",
  "RPC rejection with logs", "RPC rejection for signature verification", "gateway timeout",
  "uncoded send error", "on-chain failure", "wallet rejection",
]) {
  test(`submission distinguishes ${outcome}`, async () => {
    const wallet = Keypair.generate();
    const journal = submissionJournal(cluster, wallet.publicKey.toBase58(), memoryStorage());
    const instructions = [SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 })];
    const protocol: Pick<Protocol, "build" | "error"> = {
      build: async () => ({ instructions }), error: (cause, logs) => decodeError(SORS_PROGRAM_ID, cause, logs),
    };
    const receipts: Receipt[] = [];
    let sends = 0;
    let statusChecks = 0;
    let signature: string | undefined;
    let walletBytes: Buffer | undefined;
    const connection = {
      async getGenesisHash() {
        walletBytes?.fill(0);
        return DEVNET_GENESIS_HASH;
      },
      async getLatestBlockhash() { return { blockhash: SystemProgram.programId.toBase58(), lastValidBlockHeight: 100 }; },
      async sendRawTransaction(bytes: Uint8Array) {
        sends++;
        assert(Transaction.from(bytes).verifySignatures());
        assert.equal(bs58.encode(Transaction.from(bytes).signature!), signature);
        assert.equal(journal.load()?.signature, signature);
        if (outcome === "lost response") throw new TypeError("Failed to fetch");
        if (outcome === "unparseable response") throw new Error("Invalid Sors RPC response");
        if (outcome === "gateway timeout") throw new SolanaJSONRPCError({ code: -32004, message: "Gateway timed out" });
        if (outcome === "uncoded send error") {
          throw new SendTransactionError({ action: "simulate", signature: "", transactionMessage: "Simulation failed" });
        }
        if (outcome.startsWith("RPC rejection")) {
          throw new SolanaJSONRPCError({
            code: outcome.endsWith("signature verification") ? -32003 : -32002,
            message: "Request rejected by upstream RPC",
            data: { logs: outcome.endsWith("with logs")
              ? anchorErrorLogs(slippageError.code, slippageError.name, "Limit exceeded") : [] },
          });
        }
        return outcome === "missing acknowledgment" ? "" : signature;
      },
      async getSignatureStatuses(signatures: string[]) {
        statusChecks++;
        assert.deepEqual(signatures, [signature]);
        return { value: [{ confirmationStatus: "confirmed", err: outcome === "on-chain failure" ? "AccountInUse" : null }] };
      },
      async getTransaction(requested: string) { assert.equal(requested, signature); return null; },
    } as unknown as Connection;

    const result = await submit(connection, cluster, protocol as Protocol, wallet.publicKey, async (bytes) => {
      if (outcome === "wallet rejection") throw new WalletRejected("User rejected the transaction.");
      const signed = Transaction.from(bytes);
      signed.sign(wallet);
      signature = bs58.encode(signed.signature!);
      walletBytes = signed.serialize();
      return walletBytes;
    }, () => true, { action: { kind: "faucet", amount: 1n } }, (receipt) => {
      receipts.push(receipt);
      if (receipt.checkStatus) {
        assert.equal(receipt.phase, "Unconfirmed — submission status unknown");
        assert.equal(receipt.signature, signature);
        receipt.checkStatus();
      }
    }, journal);
    assert.equal(journal.load(), null);

    if (outcome === "wallet rejection") {
      assert.equal(sends, 0);
      assert.equal(receipts.at(-1)?.phase, "Wallet rejected");
      assert.equal(receipts.at(-1)?.signature, undefined);
      assert.equal(result, false);
    } else if (outcome.startsWith("RPC rejection")) {
      assert.equal(sends, 1);
      assert.equal(statusChecks, 0);
      assert.equal(receipts.some((receipt) => receipt.checkStatus), false);
      assert.equal(receipts.at(-1)?.phase, "Rejected before submission");
      assert.equal(receipts.at(-1)?.signature, undefined);
      assert.equal(result, false);
      assert.equal(receipts.at(-1)?.error, outcome.endsWith("with logs")
        ? `${slippageError.name} (${slippageError.code}): ${slippageError.msg}`
        : "The RPC rejected the transaction before submission.");
    } else {
      assert.equal(sends, 1);
      const failed = outcome === "on-chain failure";
      assert.equal(result, !failed);
      assert.equal(receipts.at(-1)?.phase, failed ? "On-chain failure" : "Confirmed");
      assert.equal(receipts.at(-1)?.signature, signature);
      assert.equal(receipts.some((receipt) => receipt.phase === "Unconfirmed — submission status unknown"), !failed);
    }
  });
}
