import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import type { Cluster } from "../network";
import { submissionJournal, submissionScope, type LocalSubmissionJournal } from "./pending-submission";
import { initialReceiptStore, receiptReducer, type ReceiptStore } from "./receipt-store.ts";

function useReceiptState() {
  const current = useRef(initialReceiptStore);
  const nextId = useRef(0);
  const journals = useRef(new Map<string, LocalSubmissionJournal>());
  const [snapshot, setSnapshot] = useState(current.current);
  const dispatch = useCallback((event: Parameters<typeof receiptReducer>[1]) => {
    const previous = current.current;
    const next = receiptReducer(previous, event);
    if (next === previous) return false;
    current.current = next;
    setSnapshot(next);
    return true;
  }, []);
  const id = useCallback(() => ++nextId.current, []);
  const read = useCallback((): ReceiptStore => current.current, []);
  const journalFor = useCallback((cluster: Cluster, wallet: string) => {
    const scope = submissionScope(cluster, wallet);
    let journal = journals.current.get(scope);
    if (!journal) {
      journal = submissionJournal(cluster, wallet, undefined, (warning) => {
        dispatch({ type: "journal-warning", scope, warning });
      });
      journals.current.set(scope, journal);
    }
    return journal;
  }, [dispatch]);
  return useMemo(() => ({ snapshot, dispatch, id, read, journalFor }), [snapshot, dispatch, id, read, journalFor]);
}

const ReceiptContext = createContext<ReturnType<typeof useReceiptState> | null>(null);

export function ReceiptProvider({ children }: { children: ReactNode }) {
  return <ReceiptContext.Provider value={useReceiptState()}>{children}</ReceiptContext.Provider>;
}

export function useReceiptStore() {
  const store = useContext(ReceiptContext);
  if (!store) throw new Error("ReceiptProvider is missing");
  return store;
}
