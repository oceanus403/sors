import bs58 from "bs58";
import type { Cluster } from "../network";
import { DisplayError } from "./errors.ts";
import type { Receipt } from "./transaction-state.ts";

export type PendingSubmission = {
  signature: string;
  lastValidBlockHeight: number;
  action: string;
  step: NonNullable<Receipt["step"]>;
  setupSignature?: string;
};
type UnsignedSubmission = Omit<PendingSubmission, "signature"> & { reservation: string };
export type InvalidSubmission = { acknowledge: () => void };
type Entry = PendingSubmission | UnsignedSubmission | InvalidSubmission;

const submissionNetwork = (cluster: Cluster) => cluster.name === "localnet" ? `localnet:${cluster.expectedGenesisHash}` : cluster.name;
export const submissionScope = (cluster: Cluster, wallet: string) => `${submissionNetwork(cluster)}:${wallet}`;
export type JournalWarning = "storage-unavailable";
export const isTransactionSignature = (value: string) => bs58.decodeUnsafe(value)?.length === 64;

export function submissionJournal(cluster: Cluster, wallet: string,
  storage = () => localStorage as Pick<Storage, "getItem" | "setItem" | "removeItem">,
  warn: (warning: JournalWarning) => void = () => {}) {
  const network = submissionNetwork(cluster);
  const key = `sors:pending:${submissionScope(cluster, wallet)}`;
  let pending: Entry | null = null;
  function read(store: ReturnType<typeof storage>): Entry | null {
    const raw = store.getItem(key);
    if (raw === null) return pending = null;
    try {
      const value = JSON.parse(raw);
      if (value?.cluster === network && value.wallet === wallet &&
        (typeof value.signature === "string" ? isTransactionSignature(value.signature)
          : value.signature === undefined && typeof value.reservation === "string") &&
        Number.isSafeInteger(value.lastValidBlockHeight) && value.lastValidBlockHeight >= 0 &&
        typeof value.action === "string" &&
        (value.step === "Token account setup" || value.step === "Program transaction") &&
        (value.setupSignature === undefined || (typeof value.setupSignature === "string" && isTransactionSignature(value.setupSignature)))) {
        return pending = value;
      }
    } catch { /* Invalid JSON. */ }
    return pending = { acknowledge: () => {
      try {
        const current = storage();
        if (current.getItem(key) !== raw) return;
        current.removeItem(key);
        if (current.getItem(key) !== null) throw new Error();
        pending = null;
      } catch {
        warn("storage-unavailable");
        throw new DisplayError("Can't clear pending transaction.");
      }
    } };
  }
  function inspect(): PendingSubmission | InvalidSubmission | null {
    try { read(storage()); } catch { warn("storage-unavailable"); }
    return pending && ("signature" in pending || "acknowledge" in pending) ? pending : null;
  }
  function write(entry: Entry, reservation?: string) {
    try {
      const store = storage();
      const current = read(store);
      if (current && "acknowledge" in current) throw new DisplayError("Pending transaction is unverifiable.");
      if (current && "signature" in current) throw new DisplayError("Check the pending transaction before submitting again.");
      if (reservation !== undefined && current?.reservation !== reservation) throw new Error();
      const raw = JSON.stringify({ ...entry, cluster: network, wallet });
      store.setItem(key, raw);
      if (store.getItem(key) !== raw) throw new Error();
      pending = entry;
    } catch (error) {
      if (error instanceof DisplayError) throw error;
      warn("storage-unavailable");
      throw new DisplayError("Can't save pending transaction.");
    }
  }
  return {
    inspect,
    load() {
      const entry = inspect();
      return entry && "signature" in entry ? entry : null;
    },
    reserve(entry: Omit<PendingSubmission, "signature">) {
      const reservation = crypto.randomUUID();
      write({ ...entry, reservation });
      return reservation;
    },
    save: (entry: PendingSubmission, reservation?: string) => write(entry, reservation),
    clear(submitted: string) {
      try {
        const store = storage();
        const current = read(store);
        if (!current || !("signature" in current) || current.signature !== submitted) return;
        store.removeItem(key);
        if (store.getItem(key) !== null) throw new Error();
        pending = null;
      } catch {
        warn("storage-unavailable");
        throw new DisplayError("Can't clear pending transaction.");
      }
    },
  };
}

export type LocalSubmissionJournal = ReturnType<typeof submissionJournal>;
export type SubmissionJournal = {
  load: () => PendingSubmission | null;
  reserve: (entry: Omit<PendingSubmission, "signature">) => string | Promise<string>;
  save: (entry: PendingSubmission, reservation?: string) => void | Promise<void>;
  clear: (submitted: string) => void | Promise<void>;
};
