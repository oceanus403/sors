import { useCallback, useLayoutEffect } from "react";
import type { Connection, PublicKey } from "@solana/web3.js";
import type { Cluster } from "../../network";
import type { Protocol } from "../../protocol";
import { pendingActionName } from "../action-names";
import { submissionScope, type InvalidSubmission, type LocalSubmissionJournal, type PendingSubmission, type SubmissionJournal } from "../pending-submission";
import type { GuardBroadcast } from "../read-transport";
import { useReceiptStore } from "../receipt-provider";
import { canDismissReceipt } from "../receipt-store";
import { withSubmissionLock, type SubmissionLock } from "../submission-lock";
import type { Receipt } from "../transaction-state";
import { restoreSubmission, submit, type Sign } from "../transactions";

function lockedJournal(journal: LocalSubmissionJournal, lock: SubmissionLock): SubmissionJournal {
  return {
    load: journal.load,
    reserve: (entry) => lock.run(() => journal.reserve(entry)),
    save: (entry, reservation) => lock.run(() => journal.save(entry, reservation)),
    clear: (signature) => lock.run(() => journal.clear(signature)),
  };
}

export function useSubmission(cluster: Cluster, connection: Connection | undefined, protocol: Protocol | null,
  wallet: PublicKey | null, sign: Sign, sessionGeneration: () => number, refresh: () => void, guardBroadcast: GuardBroadcast) {
  const { snapshot, dispatch, id: nextId, read, journalFor } = useReceiptStore();
  const walletKey = wallet?.toBase58() ?? "";
  const scope = submissionScope(cluster, walletKey);

  const begin = useCallback(() => {
    const id = nextId();
    if (!dispatch({ type: "start", id, scope })) return;
    return {
      id,
      update: (receipt: Receipt) => { dispatch({ type: "update", id, receipt }); },
      release: () => { if (dispatch({ type: "release", id })) refresh(); },
    };
  }, [dispatch, nextId, refresh, scope]);

  const showInvalid = useCallback((entry: InvalidSubmission, attempt: NonNullable<ReturnType<typeof begin>>) => {
    const phase = "Invalid recovery record";
    const acknowledge = () => {
      void withSubmissionLock(scope, async (lock) => { await lock.run(entry.acknowledge); }).then((acquired) => {
        dispatch({ type: "acknowledge-invalid", id: attempt.id,
          error: acquired ? undefined : "Another tab is submitting for this wallet." });
      }).catch(() => { dispatch({ type: "acknowledge-invalid", id: attempt.id, error: "Can't clear pending transaction." }); });
    };
    attempt.update({ phase, acknowledge });
  }, [dispatch, scope]);

  const recover = useCallback(function checkStatus(pending: PendingSubmission) {
    if (!walletKey || !connection || !protocol || read().submission.locked) return;
    const journal = journalFor(cluster, walletKey);
    const retry = () => checkStatus(pending);
    const attempt = begin();
    if (!attempt) return;
    const restore = (journal: Pick<SubmissionJournal, "clear">) =>
      restoreSubmission(connection, cluster, protocol, pending, journal, attempt.update, retry);
    const unknown = () => attempt.update({ phase: "Unconfirmed — submission status unknown",
      signature: pending.signature, step: pending.step, setupSignature: pending.setupSignature, checkStatus: retry });
    const ownsJournal = () => journal.load()?.signature === pending.signature;
    void (async () => {
      if (ownsJournal()) {
        if (await withSubmissionLock(scope, (lock) => restore(lockedJournal(journal, lock)))) return;
        if (ownsJournal()) return unknown();
      }
      await restore({ clear: () => {} });
    })().catch(unknown).finally(attempt.release);
  }, [begin, cluster, connection, journalFor, protocol, read, scope, walletKey]);

  useLayoutEffect(() => {
    if (!walletKey || !connection || !protocol || read().submission.locked) return;
    const entries = snapshot.entries.filter((entry) => entry.scope === scope);
    if (entries.some((entry) => entry.phase === "Invalid recovery record")) return;
    const entry = journalFor(cluster, walletKey).inspect();
    if (!entry) return;
    if (entry.kind === "invalid") {
      const attempt = begin();
      if (attempt) {
        showInvalid(entry, attempt);
        attempt.release();
      }
      return;
    }
    if (entries.some((entry) => entry.signature)) return;
    const pending = entry.submission;
    const attempt = begin();
    if (!attempt) return;
    attempt.update({ phase: "Unconfirmed — submission status unknown", signature: pending.signature,
      step: pending.step, setupSignature: pending.setupSignature, checkStatus: () => recover(pending) });
    attempt.release();
  }, [begin, cluster, connection, journalFor, protocol, read, recover, scope, showInvalid, snapshot.entries, snapshot.submission.locked, walletKey]);

  function start(input: Parameters<typeof submit>[6], after: (confirmed: boolean) => Promise<void>) {
    if (read().submission.locked) return;
    if (!connection || !protocol || !wallet) {
      dispatch({ type: "notice", id: nextId(), scope, error: "Connect a wallet on a verified network before submitting." });
      return;
    }
    const journal = journalFor(cluster, walletKey);
    const attempt = begin();
    if (!attempt) return;
    const generation = sessionGeneration();
    void withSubmissionLock(scope, async (lock) => {
      const entry = await lock.run(journal.inspect);
      if (entry) {
        if (entry.kind === "invalid") {
          showInvalid(entry, attempt);
          return;
        }
        const pending = entry.submission;
        attempt.update({ phase: `Pending: ${pendingActionName(pending.action)}`,
          checkStatus: () => recover(pending) });
        return;
      }
      const exclusive = lockedJournal(journal, lock);
      const confirmed = await submit(connection, cluster, protocol, wallet, sign, () => sessionGeneration() === generation,
        input, attempt.update, exclusive, (encoded, prepare, rejected) => guardBroadcast(encoded, async () => {
          const beforeFetch = await prepare();
          await lock.run(() => {});
          return beforeFetch;
        }, rejected), recover);
      await after(confirmed);
    }).then((acquired) => {
      if (!acquired) attempt.update({ phase: "Error", error: "Another tab is submitting for this wallet." });
    }).catch(() => {
      attempt.update({ phase: "Error", error: "Unable to lock submissions across tabs." });
    }).finally(attempt.release);
    return attempt.id;
  }
  const recentReceipts = snapshot.entries.filter((entry) => entry.scope === scope);
  const receipt = snapshot.activeId === null ? recentReceipts[0] : snapshot.entries.find((entry) => entry.id === snapshot.activeId);
  const dismissReceipt = receipt && canDismissReceipt(snapshot, receipt.id)
    ? () => { dispatch({ type: "dismiss", id: receipt.id }); } : undefined;
  const journalWarnings = snapshot.journalWarnings[receipt?.scope ?? scope] ?? [];
  return { receipt, start, recentReceipts, dismissReceipt, journalWarnings, busy: snapshot.submission.locked };
}
