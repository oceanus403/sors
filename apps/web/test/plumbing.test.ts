import assert from "node:assert/strict";
import { test } from "node:test";
import { DEVNET_GENESIS_HASH, SORS_PROGRAM_ID } from "@sors/sdk";
import { Keypair, SystemProgram, Transaction } from "@solana/web3.js";
import type { WalletAccount } from "@wallet-standard/base";
import bs58 from "bs58";
import { decodeError, DisplayError, errorText, WalletRejected } from "../src/lib/errors.ts";
import { connectCluster, verifyCluster } from "../src/lib/network-guard.ts";
import { previewTrade } from "../src/lib/queries.ts";
import { verifySignedTransaction } from "../src/lib/signed-transaction.ts";
import { submissionReducer, type SubmissionState } from "../src/lib/transaction-state.ts";
import { signWithWallet, signingAccount, supported, walletIcon, type SolanaWallet } from "../src/lib/wallet-adapter.ts";
import type { Group } from "../src/protocol";
import { slippageBps } from "../src/units.ts";
import { anchorErrorLogs, idlErrors, slippageError } from "./idl-errors.ts";

test("the web decoder covers every SDK IDL error by its canonical name and message", () => {
  assert(idlErrors.length > 0);
  for (const { code, name, msg } of idlErrors) {
    assert.equal(decodeError(SORS_PROGRAM_ID, null, anchorErrorLogs(code, "UntrustedName", "Untrusted message")),
      `${name} (${code}): ${msg}`.slice(0, 240));
  }
});

test("external error text and forged log messages never appear in display errors", () => {
  const secret = "https://user:secret@rpc.example/?token=private";
  assert.equal(errorText(new Error(secret)), "Transaction failed.");
  assert.equal(errorText(new DisplayError("x".repeat(300))).length, 240);
  const logs = anchorErrorLogs(slippageError.code, secret, secret);
  assert.equal(decodeError(SORS_PROGRAM_ID, null, logs), `${slippageError.name} (${slippageError.code}): ${slippageError.msg}`);
  assert(!decodeError(SORS_PROGRAM_ID, null, logs).includes(secret));
  assert.equal(decodeError(SystemProgram.programId, new Error(secret), logs), "Transaction failed.");
});

test("network guard fails closed on missing or mismatched genesis and does not expose network errors", async () => {
  const endpoint = "http://127.0.0.1:8899";
  let calls = 0;
  const rpc = { async getGenesisHash() { calls++; return DEVNET_GENESIS_HASH; } };
  await assert.rejects(verifyCluster(rpc, { endpoint, name: "localnet", expectedGenesisHash: "" }), /expected Localnet genesis hash is unavailable/);
  assert.equal(calls, 0);
  await assert.rejects(verifyCluster(rpc, { endpoint, name: "localnet", expectedGenesisHash: SystemProgram.programId.toBase58() }), /genesis hash does not match/);
  await assert.rejects(verifyCluster({ async getGenesisHash() { throw new Error("rpc.example?token=secret"); } },
    { name: "devnet", endpoint: "https://api.devnet.solana.com" }), { message: "Unable to verify the RPC network." });
});

test("verified web connections use the SDK redacting transport for subsequent queries", async (t) => {
  const endpoint = "https://rpc.example/?token=private";
  t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    const { id, method } = JSON.parse(String(init?.body));
    return Response.json(method === "getGenesisHash"
      ? { jsonrpc: "2.0", id, result: DEVNET_GENESIS_HASH }
      : { jsonrpc: "2.0", id, error: { code: -32000, message: `Cannot reach ${endpoint}` } });
  });
  const { connection } = await connectCluster({ name: "devnet", endpoint });
  await assert.rejects(connection.getBlockHeight(), (error: Error) => {
    assert.match(error.message, /<redacted>/);
    assert.doesNotMatch(error.message, /token=private/);
    return true;
  });
});

test("the signing adapter selects a valid chain account and replaces rejection details", async () => {
  const publicKey = Keypair.generate().publicKey;
  const account: WalletAccount = {
    address: publicKey.toBase58(), publicKey: publicKey.toBytes(), chains: ["solana:devnet"], features: ["solana:signTransaction"],
  };
  const wallet: SolanaWallet = {
    version: "1.0.0", name: "Unit wallet", icon: "data:image/svg+xml;base64,IA==", chains: account.chains, accounts: [account],
    features: {
      "standard:connect": { version: "1.0.0", connect: async () => ({ accounts: [account] }) },
      "standard:events": { version: "1.0.0", on: () => () => {} },
      "solana:signTransaction": {
        version: "1.0.0", supportedTransactionVersions: ["legacy"],
        signTransaction: async () => { throw Object.assign(new Error("rejected at https://rpc.example/?key=secret"), { code: 4001 }); },
      },
    },
  };
  assert(supported(wallet));
  const withVersions = (supportedTransactionVersions: readonly ("legacy" | 0 | 1)[]): SolanaWallet => ({
    ...wallet,
    features: {
      ...wallet.features,
      "solana:signTransaction": { ...wallet.features["solana:signTransaction"], supportedTransactionVersions },
    },
  });
  assert(supported(withVersions([0, "legacy"])));
  assert(!supported(withVersions([0])));
  assert(!supported(withVersions([])));
  assert.equal(signingAccount(wallet.accounts, "solana:localnet"), undefined);
  assert.equal(signingAccount([{ ...account, address: "invalid" }, account], "solana:devnet"), account);
  await assert.rejects(signWithWallet(wallet, account, "solana:devnet", new Uint8Array()), (error) =>
    error instanceof WalletRejected && error.message === "User rejected the transaction.");
});

test("signing verifies a private copy, the message, and the expected signature", () => {
  const signer = Keypair.generate();
  const transaction = new Transaction({ feePayer: signer.publicKey, recentBlockhash: SystemProgram.programId.toBase58() }).add(
    SystemProgram.transfer({ fromPubkey: signer.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 }),
  );
  const message = transaction.serializeMessage();
  assert.throws(() => verifySignedTransaction(transaction.serialize({ requireAllSignatures: false }), message, signer.publicKey), /invalid signature/);
  transaction.sign(signer);
  const original = transaction.serialize();
  const expected = Buffer.from(original);
  const copy = verifySignedTransaction(original, message, signer.publicKey);
  original.fill(0);
  assert.deepEqual(Buffer.from(copy.bytes), expected);
  assert.equal(copy.signature, bs58.encode(transaction.signature!));
  assert.throws(() => verifySignedTransaction(expected, Uint8Array.from([1]), signer.publicKey), /changed the transaction message/);
  assert.throws(() => verifySignedTransaction(expected, message, Keypair.generate().publicKey), /invalid signature/);
});

test("wallet icons only accept bounded base64 image URLs", () => {
  assert.equal(walletIcon("data:image/png;base64,IA=="), "data:image/png;base64,IA==");
  assert.equal(walletIcon("https://wallet.example/icon.png"), undefined);
  assert.equal(walletIcon("data:text/html;base64,IA=="), undefined);
  assert.equal(walletIcon("data:image/png;base64,!!!!"), undefined);
  assert.equal(walletIcon("data:image/png;base64," + "AAAA".repeat(8192)), undefined);
});

test("recoverable unknown receipts release the in-flight lock without losing the signature", () => {
  const idle: SubmissionState = { locked: false, receipt: null };
  const started = submissionReducer(idle, { type: "start" });
  for (const phase of ["Unconfirmed — submission status unknown", "Unconfirmed — status unknown"] as const) {
    const receipt = { phase, signature: "signed", checkStatus() {} };
    const unknown = submissionReducer(started, { type: "update", receipt });
    assert.equal(submissionReducer(unknown, { type: "start" }), unknown);
    assert.deepEqual(submissionReducer(unknown, { type: "release" }), { locked: false, receipt });
    assert.equal(unknown.receipt?.signature, "signed");
    const confirmed = submissionReducer(unknown, { type: "update", receipt: { phase: "Confirmed", signature: "signed" } });
    assert.equal(submissionReducer(confirmed, { type: "release" }).locked, false);
  }
});

test("the quote helper delegates to the SDK adapter using exact bigint inputs", () => {
  const group = {} as Group;
  const quote = {} as ReturnType<typeof previewTrade>["quote"];
  const adapter = { quote(...args: unknown[]) {
    assert.deepEqual(args, [group, "buy", 3, 1_234_567n, 50n]);
    return quote;
  } };
  assert.deepEqual(previewTrade(adapter, group, "buy", 3, "1.234567", "0.50%"),
    { group, mask: 3, quote, quantity: 1_234_567n, tolerance: 50n });
  assert.throws(() => previewTrade(adapter, group, "buy", 3, "1.2345678", "0.50%"), /six decimals/);
  assert.throws(() => previewTrade(adapter, group, "sell", 3, "1", "100%"), /Sell slippage must be less than 100%/);
  assert.equal(slippageBps("99.99%", "sell"), 9_999n);
});

test("slippage converts a decimal percent to exact integer basis points", () => {
  for (const [input, expected] of [["0", 0n], ["0.01", 1n], ["1%", 100n], ["12.3", 1230n], [" 99.99% ", 9999n], ["100.00", 10_000n]] as const) {
    assert.equal(slippageBps(input), expected, input);
  }
  for (const input of ["", "-1", "1e-2", "1.001", "100.01%", "101", "NaN", "1%%"]) {
    assert.throws(() => slippageBps(input), DisplayError, input);
  }
});
