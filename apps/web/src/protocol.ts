import type { Connection, PublicKey, TransactionInstruction } from "@solana/web3.js";
import type { LocatedGroup } from "@sors/sdk";

export type Status = "Funding" | "Open" | "Frozen" | "Resolved" | "Canceled";
export type Side = "buy" | "sell";
export type Rational = { numerator: bigint; denominator: bigint };
export type Quote = { gross: bigint; fee: bigint; cash: bigint; average: Rational; impact: Rational; limit: bigint };

export type GroupSummary = {
  address: PublicKey;
  label: string;
  creator: PublicKey;
  status: Status;
  expiry: bigint;
  strikes: bigint[];
};

export type Group = GroupSummary & {
  b: bigint;
  feeBps: bigint;
  initialized: number;
  root: string;
  depth: number;
  leafIndex: number;
  q: bigint[];
  l: bigint[];
  prices: Rational[];
  reserve: bigint;
  vault: bigint;
  liability: bigint;
  free: bigint;
  lpSupply: bigint;
  winner: number | null;
  price: bigint | null;
  winningSupply: bigint;
  source: LocatedGroup;
  inventory: { collateral: bigint; atoms: (bigint | null)[]; shares: bigint } | null;
};

export type Wrapper = { initialized: number; active: boolean; balance: bigint | null };
export type ScenarioCommitment = Pick<Group, "address" | "expiry" | "leafIndex" | "depth" | "root">;
export type CreateGroup = {
  id: bigint;
  label: string;
  expiry: bigint;
  strikes: bigint[];
  b: bigint;
  feeBps: bigint;
  root: Uint8Array;
  depth: number;
  leafIndex: number;
};
export type Action =
  | { kind: "initializeConfig" }
  | { kind: "faucet"; amount: bigint }
  | { kind: "initializeGroup"; params: Omit<CreateGroup, "root" | "depth" | "leafIndex">; scenario: unknown }
  | { kind: "initializeAtom"; index: number }
  | { kind: "lpDeposit" | "split" | "merge" | "wrap" | "unwrap" | "redeem"; amount: bigint }
  | { kind: "lpWithdrawFunding" | "lpExit"; shares: bigint; minimum: bigint }
  | { kind: "openGroup" | "cancelGroup" | "freeze" | "initializeWrapper" | "activateWrapper" }
  | { kind: Side; mask: number; amount: bigint; slippage: bigint }
  | { kind: "initializeWrapperEscrow"; index: number }
  | { kind: "resolve"; fixture: unknown };

export interface Protocol {
  clock(): Promise<bigint>;
  hasConfig(): Promise<boolean>;
  listAnalyticsMarkets(): Promise<Pick<Group, "status" | "expiry" | "vault" | "winningSupply" | "l">[]>;
  getGroup(address: PublicKey, wallet: PublicKey | null): Promise<Group>;
  getWrapper(group: Group, mask: number, wallet: PublicKey | null): Promise<Wrapper | null>;
  getCollateral(wallet: PublicKey): Promise<bigint>;
  groupAddress(wallet: PublicKey, id: bigint): Promise<PublicKey>;
  hasGroup(address: PublicKey): Promise<boolean>;
  quote(group: Group, side: Side, mask: number, amount: bigint, slippage: bigint): Quote;
  lpEstimate(group: Group, shares: bigint): bigint;
  maskPrice(group: Group, mask: number): Rational;
  inspectProof(group: ScenarioCommitment, fixture: unknown): { price: bigint; siblings: string[] };
  build(input: {
    wallet: PublicKey;
    group?: Group;
    wrapperMask?: number;
    action: Action;
  }): Promise<{ instructions: TransactionInstruction[]; setup?: TransactionInstruction[] }>;
  error(cause: unknown, logs?: readonly string[]): string;
}

export type ProtocolFactory = (connection: Connection, configuredProgram?: PublicKey, batchReads?: boolean) => Protocol;
