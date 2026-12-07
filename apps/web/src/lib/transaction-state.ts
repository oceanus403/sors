export type Receipt = {
  phase: "Preparing" | "Awaiting wallet" | "Submitting" | "Confirming" | "Unconfirmed — status unknown" |
    "Unconfirmed — submission status unknown" | "Expired — status unverifiable" | "Confirmed" | "Wallet rejected" |
    "On-chain failure" | "Rejected before submission" | "Error" | "Invalid recovery record" | `Pending: ${string}`;
  step?: "Token account setup" | "Program transaction";
  setupSignature?: string;
  signature?: string;
  error?: string;
  checkStatus?: () => void;
  acknowledge?: () => void;
};

export type SubmissionState = { locked: boolean; receipt: Receipt | null };
const acknowledgedExpiry = (receipt: Receipt) => receipt.phase === "Expired — status unverifiable" && !receipt.acknowledge;
type Event =
  | { type: "start" }
  | { type: "update"; receipt: Receipt }
  | { type: "release" };

export function submissionReducer(state: SubmissionState, event: Event): SubmissionState {
  switch (event.type) {
    case "start":
      return state.locked ? state : { locked: true, receipt: { phase: "Preparing" } };
    case "update":
      return state.locked ? { ...state, receipt: event.receipt } : state;
    case "release":
      return state.receipt && (state.receipt.checkStatus || acknowledgedExpiry(state.receipt) ||
        ["Confirmed", "Error", "Wallet rejected", "On-chain failure", "Rejected before submission", "Invalid recovery record"].includes(state.receipt.phase))
        ? { ...state, locked: false } : state;
  }
}
