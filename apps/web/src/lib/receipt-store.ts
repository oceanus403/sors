import { submissionReducer, type Receipt, type SubmissionState } from "./transaction-state.ts";
import type { JournalWarning } from "./pending-submission.ts";

export type StoredReceipt = Receipt & { id: number; scope: string };
export type ReceiptStore = {
  submission: SubmissionState;
  activeId: number | null;
  entries: readonly StoredReceipt[];
  journalWarnings: Readonly<Record<string, readonly JournalWarning[]>>;
};
export const initialReceiptStore: ReceiptStore = {
  submission: { locked: false, receipt: null }, activeId: null, entries: [], journalWarnings: {},
};
export const RECEIPT_LIMIT = 10;

type ReceiptEvent =
  | { type: "start"; id: number; scope: string }
  | { type: "update"; id: number; receipt: Receipt }
  | { type: "release"; id: number }
  | { type: "notice"; id: number; scope: string; error: string }
  | { type: "journal-warning"; scope: string; warning: JournalWarning }
  | { type: "acknowledge-invalid"; id: number; error?: string }
  | { type: "dismiss"; id: number };

export function canDismissReceipt(state: ReceiptStore, id: number) {
  return !state.submission.locked && state.entries.some((entry) => entry.id === id &&
    entry.phase !== "Unconfirmed — status unknown" && entry.phase !== "Unconfirmed — submission status unknown" && !entry.acknowledge);
}

function store(entries: readonly StoredReceipt[], entry: StoredReceipt) {
  const rest = entries.filter((item) => item.id !== entry.id &&
    !(item.scope === entry.scope && ((entry.signature && item.signature === entry.signature) ||
      (entry.phase === "Invalid recovery record" && item.phase === entry.phase))));
  return [entry, ...rest].slice(0, RECEIPT_LIMIT);
}

export function receiptReducer(state: ReceiptStore, event: ReceiptEvent): ReceiptStore {
  switch (event.type) {
    case "start": {
      const submission = submissionReducer(state.submission, { type: "start" });
      if (submission === state.submission || !submission.receipt) return state;
      const entry = { ...submission.receipt, id: event.id, scope: event.scope };
      return { ...state, submission, activeId: event.id, entries: store(state.entries, entry) };
    }
    case "update": {
      if (state.activeId !== event.id || !state.submission.locked) return state;
      const current = state.entries.find((entry) => entry.id === event.id);
      if (!current) return state;
      const entry = { ...event.receipt, id: event.id, scope: current.scope };
      return { ...state, submission: submissionReducer(state.submission, event), entries: store(state.entries, entry) };
    }
    case "release": {
      if (state.activeId !== event.id || !state.submission.locked) return state;
      const submission = submissionReducer(state.submission, event);
      return submission === state.submission ? state : { ...state, submission, activeId: null };
    }
    case "notice": {
      if (state.submission.locked || state.entries.some((item) => item.scope === event.scope && item.phase === "Error" && item.error === event.error)) return state;
      return { ...state, entries: store(state.entries, { id: event.id, scope: event.scope, phase: "Error", error: event.error }) };
    }
    case "journal-warning": {
      const warnings = state.journalWarnings[event.scope] ?? [];
      if (warnings.includes(event.warning)) return state;
      return { ...state, journalWarnings: { ...state.journalWarnings, [event.scope]: [...warnings, event.warning] } };
    }
    case "dismiss":
      return canDismissReceipt(state, event.id)
        ? { ...state, entries: state.entries.filter((entry) => entry.id !== event.id) } : state;
    case "acknowledge-invalid":
      return { ...state, entries: state.entries.flatMap((entry) =>
        entry.id !== event.id || entry.phase !== "Invalid recovery record" ? [entry] :
          event.error ? [{ ...entry, error: event.error }] : []) };
  }
}
