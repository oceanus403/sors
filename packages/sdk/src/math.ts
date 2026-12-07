import { inRange, I128_MIN, I128_MAX, U128_MAX, U64_MAX } from "./integers.ts";

export const MIN_ATOMS = 2;
export const MAX_ATOMS = 8;
export const MIN_B = 1_000_000n;
export const MAX_B = 1_000_000_000_000n;
export const MAX_QUANTITY = 1_000_000_000_000n;
export const MAX_FEE_BPS = 100;
export const BPS_DENOMINATOR = 10_000n;

export type MathErrorName =
  | "Overflow" | "InvalidOutcomeCount" | "InvalidLiquidity" | "InvalidQuantity"
  | "InvalidAmount" | "InvalidMask" | "InvalidFee" | "InvalidStrikes"
  | "ZeroQuote" | "ZeroPayout" | "LiabilityBound" | "InsufficientReserve";

export class MathError extends Error {
  readonly code: MathErrorName;

  constructor(code: MathErrorName) {
    super(code);
    this.name = code;
    this.code = code;
  }
}

export type Side = "buy" | "sell";
export interface Prices {
  readonly n: number;
  readonly numerators: readonly bigint[];
  readonly denominator: bigint;
  maskNumerator(mask: number): bigint;
}
export interface Potential {
  readonly numerator: bigint;
  readonly k: number;
}
export interface TradeQuote {
  readonly side: Side;
  readonly gross: bigint;
  readonly fee: bigint;
  readonly cash: bigint;
  readonly qNext: readonly bigint[];
  readonly lNext: readonly bigint[];
}

function validateN(n: number): void {
  if (!Number.isInteger(n) || n < MIN_ATOMS || n > MAX_ATOMS) {
    throw new MathError("InvalidOutcomeCount");
  }
}

function validateB(b: bigint): void {
  if (!inRange(b, MIN_B, MAX_B)) throw new MathError("InvalidLiquidity");
}

function validateQBounds(q: readonly bigint[]): void {
  for (const qi of q) {
    if (!inRange(qi, -MAX_QUANTITY, MAX_QUANTITY)) throw new MathError("InvalidQuantity");
  }
}

function validateFee(feeBps: number): void {
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > MAX_FEE_BPS) {
    throw new MathError("InvalidFee");
  }
}

function u64(value: bigint): bigint {
  if (!inRange(value, 0n, U64_MAX)) throw new MathError("Overflow");
  return value;
}

export function allMask(n: number): number {
  validateN(n);
  return (1 << n) - 1;
}

export function maskIndices(mask: number, n: number): number[] {
  const all = allMask(n);
  if (!Number.isInteger(mask) || mask < 0 || mask > all) throw new MathError("InvalidMask");
  return Array.from({ length: n }, (_, i) => i).filter(i => (mask & (1 << i)) !== 0);
}

export function validateTradeMask(mask: number, n: number): void {
  const size = maskIndices(mask, n).length;
  if (size === 0 || size === n) throw new MathError("InvalidMask");
}

export function validateWrapperMask(mask: number, n: number): void {
  const size = maskIndices(mask, n).length;
  if (size < 2 || size === n) throw new MathError("InvalidMask");
}

// The protocol bounds on b, q and n keep every support and potential intermediate in i128.
function support(q: readonly bigint[], b: bigint): { k: number; a: bigint; sq: bigint } {
  validateN(q.length);
  validateB(b);
  validateQBounds(q);
  const order = q.map((_, i) => i).sort((i, j) => q[i] > q[j] ? -1 : q[i] < q[j] ? 1 : i - j);
  let a = 0n;
  let sq = 0n;
  let best = { k: 0, a, sq };
  for (let k = 1; k <= q.length; k++) {
    const x = q[order[k - 1]];
    a += x;
    sq += x * x;
    if (BigInt(k) * x > a - b) best = { k, a, sq };
  }
  return best;
}

export function projectPrices(q: readonly bigint[], b: bigint): Prices {
  const { k, a } = support(q, b);
  const n = q.length;
  const numerators = Object.freeze(Array.from({ length: MAX_ATOMS }, (_, i) => {
    const value = i < n ? BigInt(k) * q[i] - a + b : 0n;
    return value > 0n ? value : 0n;
  }));
  return {
    n,
    numerators,
    denominator: BigInt(k) * b,
    maskNumerator: (mask) => maskIndices(mask, n).reduce((sum, i) => sum + numerators[i], 0n),
  };
}

export function potential(q: readonly bigint[], b: bigint): Potential {
  const { k, a, sq } = support(q, b);
  return { k, numerator: BigInt(k) * sq - (a - b) ** 2n };
}

export function signedCeilDiv(num: bigint, den: bigint): bigint {
  if (!inRange(num, I128_MIN, I128_MAX) || !inRange(den, 1n, I128_MAX)) {
    throw new MathError("Overflow");
  }
  return num / den + (num % den > 0n ? 1n : 0n);
}

export function costDelta(qOld: readonly bigint[], qNew: readonly bigint[], b: bigint): bigint {
  if (qOld.length !== qNew.length) throw new MathError("InvalidOutcomeCount");
  const old = potential(qOld, b);
  const next = potential(qNew, b);
  return signedCeilDiv(
    next.numerator * BigInt(old.k) - old.numerator * BigInt(next.k),
    2n * b * BigInt(old.k) * BigInt(next.k),
  );
}

export function fee(gross: bigint, feeBps: number): bigint {
  validateFee(feeBps);
  if (!inRange(gross, I128_MIN, I128_MAX)) throw new MathError("Overflow");
  const product = (gross < 0n ? -gross : gross) * BigInt(feeBps);
  if (product > U128_MAX) throw new MathError("Overflow");
  return u64((product + BPS_DENOMINATOR - 1n) / BPS_DENOMINATOR);
}

export function quoteTrade(
  q: readonly bigint[], l: readonly bigint[], b: bigint, feeBps: number,
  mask: number, amount: bigint, side: Side,
): TradeQuote {
  const n = q.length;
  validateN(n);
  if (l.length !== n) throw new MathError("InvalidOutcomeCount");
  validateB(b);
  validateFee(feeBps);
  validateQBounds(q);
  for (const li of l) {
    if (!inRange(li, 0n, MAX_QUANTITY)) throw new MathError("LiabilityBound");
  }
  validateTradeMask(mask, n);
  if (!inRange(amount, 1n, MAX_QUANTITY)) throw new MathError("InvalidAmount");
  if (side !== "buy" && side !== "sell") throw new TypeError("Invalid side");
  const qNext = Array.from({ length: MAX_ATOMS }, (_, i) => q[i] ?? 0n);
  const lNext = Array.from({ length: MAX_ATOMS }, (_, i) => l[i] ?? 0n);
  const delta = side === "buy" ? amount : -amount;
  for (const i of maskIndices(mask, n)) {
    qNext[i] += delta;
    lNext[i] += delta;
    if (!inRange(qNext[i], -MAX_QUANTITY, MAX_QUANTITY)) throw new MathError("InvalidQuantity");
    if (!inRange(lNext[i], 0n, MAX_QUANTITY)) throw new MathError("LiabilityBound");
  }
  const gross = costDelta(q, qNext.slice(0, n), b);
  if (side === "buy" ? gross <= 0n : gross >= 0n) throw new MathError("ZeroQuote");
  const f = fee(gross, feeBps);
  const cash = side === "buy" ? gross + f : -gross - f;
  if (cash <= 0n) throw new MathError("ZeroPayout");
  return { side, gross, fee: f, cash: u64(cash), qNext, lNext };
}

export function reserveBound(b: bigint, n: number): bigint {
  validateN(n);
  validateB(b);
  const den = 2n * BigInt(n);
  return (b * BigInt(n - 1) + den - 1n) / den;
}

export function maximumLiability(l: readonly bigint[]): bigint {
  validateN(l.length);
  let maximum = 0n;
  for (const li of l) {
    u64(li);
    if (li > maximum) maximum = li;
  }
  return maximum;
}

export function validateStrikes(strikes: readonly bigint[]): void {
  validateN(strikes.length + 1);
  let previous = 0n;
  for (const strike of strikes) {
    if (!inRange(strike, previous + 1n, U64_MAX)) throw new MathError("InvalidStrikes");
    previous = strike;
  }
}

export function winnerIndex(strikes: readonly bigint[], price: bigint): number {
  validateStrikes(strikes);
  u64(price);
  return strikes.filter(strike => strike < price).length;
}

export function quoteLpExit(vault: bigint, winningSupply: bigint, lpSupply: bigint, shares: bigint): bigint {
  if (!inRange(shares, 1n, u64(lpSupply))) throw new MathError("InvalidAmount");
  const equity = u64(vault) - u64(winningSupply);
  if (equity < 0n) throw new MathError("InsufficientReserve");
  return equity * shares / lpSupply;
}

export function checkSolvency(vault: bigint, l: readonly bigint[]): void {
  if (u64(vault) < maximumLiability(l)) throw new MathError("InsufficientReserve");
}
