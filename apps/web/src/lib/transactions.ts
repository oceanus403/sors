import { buildTransaction } from "@sors/sdk";
import { SolanaJSONRPCError, SolanaJSONRPCErrorCode, type Connection, type PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { Buffer } from "buffer";
import type { Action, Group, Protocol } from "../protocol";
import type { Cluster } from "../network";
import { DisplayError, WalletRejected } from "./errors.ts";
import { verifyCluster } from "./network-guard.ts";
import type { PendingSubmission, SubmissionJournal } from "./pending-submission.ts";
import { rpcStatusDeadline, type GuardBroadcast } from "./read-transport.ts";
import { verifySignedTransaction } from "./signed-transaction.ts";
import type { Receipt } from "./transaction-state.ts";

export type Sign = (transaction: Uint8Array) => Promise<Uint8Array>;

class ExpiredStatusUnverifiable extends Error {
  constructor() { super("The transaction expired and its status could not be verified."); }
}

const isConfirmed = (status: Awaited<ReturnType<Connection["getSignatureStatuses"]>>["value"][number] | undefined) =>
  status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized";

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function statusRead<T>(read: () => Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([read(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("RPC status read timed out.")), rpcStatusDeadline);
    })]);
  } finally {
    clearTimeout(timer);
  }
}
const walletChangedBeforeBroadcast = "Wallet changed. Transaction was not submitted.";

function sendWithDeadline(connection: Connection, bytes: Uint8Array, verify: () => Promise<void>,
  beforeFetch: () => void, onHttp429: () => void, guardBroadcast?: GuardBroadcast) {
  return new Promise<string>((resolve, reject) => {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const start = () => {
      beforeFetch();
      timeout = setTimeout(() => reject(new Error("RPC send timed out.")), 30_000);
    };
    const prepare = async () => { await verify(); return start; };
    const release = guardBroadcast?.(Buffer.from(bytes).toString("base64"), prepare, onHttp429);
    void Promise.resolve().then(async () => {
      if (!release) (await prepare())();
      return connection.sendRawTransaction(bytes, { preflightCommitment: "confirmed" });
    })
      .then(resolve, reject).finally(() => {
        clearTimeout(timeout);
        release?.();
      });
  });
}

export async function confirmSignature(
  connection: Pick<Connection, "getSignatureStatuses" | "getBlockHeight">,
  signature: string,
  lastValidBlockHeight: number,
) {
  const readStatus = async (searchTransactionHistory = false) =>
    (await statusRead(() => connection.getSignatureStatuses([signature], { searchTransactionHistory }))).value[0];
  for (;;) {
    const status = await readStatus().catch(() => undefined);
    if (status && isConfirmed(status)) return status;
    const expired = await statusRead(() => connection.getBlockHeight("confirmed")) > lastValidBlockHeight;
    if (expired) {
      const finalizedHeight = await statusRead(() => connection.getBlockHeight("finalized")).catch(() => undefined);
      const finalStatus = await readStatus(true).catch(() => undefined);
      if (finalStatus && isConfirmed(finalStatus)) return finalStatus;
      const recent = await readStatus().catch(() => undefined);
      if (recent && isConfirmed(recent)) return recent;
      if (finalStatus !== null || recent !== null || finalizedHeight === undefined || finalizedHeight <= lastValidBlockHeight) {
        throw new Error("Signature status unavailable.");
      }
      throw new ExpiredStatusUnverifiable();
    }
    if (status === undefined) throw new Error("Signature status unavailable.");
    await delay(500);
  }
}

async function resolvePending(connection: Connection, protocol: Pick<Protocol, "error">,
  pending: PendingSubmission, journal: Pick<SubmissionJournal, "clear">, update: (receipt: Receipt) => void) {
  const { signature, step, setupSignature } = pending;
  const report = (phase: Receipt["phase"], error?: string) => update({ phase, signature, step, setupSignature, error });
  let value;
  try {
    value = await confirmSignature(connection, signature, pending.lastValidBlockHeight);
  } catch (error) {
    if (error instanceof ExpiredStatusUnverifiable) {
      return new Promise<false>((resolve, reject) => {
        update({
          signature, step, setupSignature, phase: "Expired — status unverifiable",
          acknowledge: () => {
            void Promise.resolve().then(() => journal.clear(signature)).then(() => {
              update({ signature, step, setupSignature, phase: "Expired — status unverifiable" });
              resolve(false);
            }, reject);
          },
        });
      });
    }
    throw error;
  }
  if (value.err) {
    const record = await statusRead(() => connection.getTransaction(signature, {
      commitment: "confirmed", maxSupportedTransactionVersion: 0,
    })).catch(() => null);
    await journal.clear(signature);
    report("On-chain failure", protocol.error(value.err, record?.meta?.logMessages ?? undefined));
    return false;
  }
  await journal.clear(signature);
  return true;
}

export async function restoreSubmission(connection: Connection, cluster: Cluster, protocol: Pick<Protocol, "error">,
  pending: PendingSubmission, journal: Pick<SubmissionJournal, "clear">, update: (receipt: Receipt) => void, checkStatus: () => void) {
  const fields = { signature: pending.signature, step: pending.step, setupSignature: pending.setupSignature };
  update({ ...fields, phase: "Confirming" });
  try {
    await statusRead(() => verifyCluster(connection, cluster));
    if (await resolvePending(connection, protocol, pending, journal, update)) update({ ...fields, phase: "Confirmed" });
  } catch {
    update({ ...fields, phase: "Unconfirmed — submission status unknown", checkStatus });
  }
}

export async function submit(
  connection: Connection,
  cluster: Cluster,
  protocol: Protocol,
  wallet: PublicKey,
  sign: Sign,
  stillConnected: () => boolean,
  input: { action: Action; group?: Group; wrapperMask?: number },
  update: (receipt: Receipt) => void,
  journal: SubmissionJournal,
  guardBroadcast?: GuardBroadcast,
  checkStatus?: (pending: PendingSubmission) => void,
): Promise<boolean> {
  let signature: string | undefined;
  let setupSignature: string | undefined;
  let step: Receipt["step"];
  const report = (phase: Receipt["phase"], error?: string) => update({ phase, step, signature, setupSignature, error });
  async function waitForConfirmation(pending: PendingSubmission, acknowledged: boolean, reverify = false) {
    const phase = acknowledged ? "Unconfirmed — status unknown" : "Unconfirmed — submission status unknown";
    report(acknowledged ? "Confirming" : phase);
    try {
      if (!acknowledged || reverify) await statusRead(() => verifyCluster(connection, cluster));
      return await resolvePending(connection, protocol, pending, journal, update);
    } catch {
      update({ phase, step, signature: pending.signature, setupSignature,
        checkStatus: checkStatus && (() => checkStatus(pending)) });
      return false;
    }
  }
  async function send(instructions: TransactionInstruction[], currentStep: PendingSubmission["step"]) {
    step = currentStep;
    signature = undefined;
    const block = await connection.getLatestBlockhash("confirmed");
    const transaction = buildTransaction(wallet, block, instructions);
    await verifyCluster(connection, cluster);
    if (!stillConnected()) throw new DisplayError("Wallet changed. Reconnect before signing.");
    const entry = {
      lastValidBlockHeight: block.lastValidBlockHeight, step: currentStep, setupSignature,
      action: input.group ? `${input.action.kind} ${input.group.address.toBase58()}` : input.action.kind,
    };
    const reservation = await journal.reserve(entry);
    if (!stillConnected()) throw new DisplayError("Wallet changed. Reconnect before signing.");
    report("Awaiting wallet");
    const originalMessage = transaction.serializeMessage();
    const signed = verifySignedTransaction(
      await sign(transaction.serialize({ requireAllSignatures: false })), originalMessage, wallet,
    );
    if (!stillConnected()) throw new DisplayError(walletChangedBeforeBroadcast);
    const pending = { ...entry, signature: signed.signature };
    await journal.save(pending, reservation);
    signature = pending.signature;
    let broadcastStarted = false;
    report("Submitting");
    for (let attempt = 0; ; attempt++) {
      if (attempt > 0) {
        await delay(Math.min(500 * 2 ** (attempt - 1), 4_000));
        try {
          if (!stillConnected()) return waitForConfirmation(pending, true, true);
          await statusRead(() => verifyCluster(connection, cluster));
          const status = (await statusRead(() => connection.getSignatureStatuses([pending.signature]))).value[0];
          if (isConfirmed(status) || await statusRead(() => connection.getBlockHeight("confirmed")) > block.lastValidBlockHeight) {
            return waitForConfirmation(pending, true);
          }
        } catch {
          return waitForConfirmation(pending, false);
        }
      }
      let receivedHttp429 = false;
      try {
        const acknowledged = await sendWithDeadline(connection, signed.bytes, async () => {
          if (!stillConnected()) throw new DisplayError(walletChangedBeforeBroadcast);
          await statusRead(() => verifyCluster(connection, cluster));
        }, () => {
          if (!stillConnected()) throw new DisplayError(walletChangedBeforeBroadcast);
          broadcastStarted = true;
        }, () => { receivedHttp429 = true; }, guardBroadcast) === signature;
        return waitForConfirmation(pending, acknowledged);
      } catch (error) {
        if (!broadcastStarted) {
          await journal.clear(signature);
          signature = undefined;
          throw error;
        }
        if (receivedHttp429) continue;
        if (attempt === 0 && error instanceof SolanaJSONRPCError && (
          error.code === SolanaJSONRPCErrorCode.JSON_RPC_SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE ||
          error.code === SolanaJSONRPCErrorCode.JSON_RPC_SERVER_ERROR_TRANSACTION_SIGNATURE_VERIFICATION_FAILURE
        )) {
          await journal.clear(signature);
          signature = undefined;
          report("Rejected before submission", protocol.error(
            new DisplayError("The RPC rejected the transaction before submission."),
            Array.isArray(error.data?.logs) ? error.data.logs : undefined,
          ));
          return false;
        }
        return waitForConfirmation(pending, false);
      }
    }
  }
  try {
    report("Preparing");
    await verifyCluster(connection, cluster);
    if (!stillConnected()) throw new DisplayError("Wallet changed. Reconnect before signing.");
    const plan = await protocol.build({ wallet, ...input });
    if (plan.setup) {
      if (!await send(plan.setup, "Token account setup")) return false;
      setupSignature = signature;
    }
    if (!await send(plan.instructions, "Program transaction")) return false;
    report("Confirmed");
    return true;
  } catch (error) {
    report(error instanceof WalletRejected ? "Wallet rejected" : "Error", protocol.error(error));
    return false;
  }
}
