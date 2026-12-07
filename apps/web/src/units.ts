import type { GroupSummary, Rational, Side, Status } from "./protocol";
import { DisplayError } from "./lib/display-error.ts";

const scale = 1_000_000n;
const u64Max = (1n << 64n) - 1n;

export function integer(value: string, label: string, max = u64Max): bigint {
  if (!/^\d{1,20}$/.test(value.trim())) throw new DisplayError(`${label} must be an unsigned integer.`);
  const result = BigInt(value.trim());
  if (result > max) throw new DisplayError(`${label} is out of range.`);
  return result;
}

export function amount(value: string, label = "Quantity"): bigint {
  const match = /^(\d{1,20})(?:\.(\d{1,6}))?$/.exec(value.trim());
  if (!match) throw new DisplayError(`${label} requires a nonnegative number with at most six decimals.`);
  const result = BigInt(match[1]) * scale + BigInt((match[2] ?? "").padEnd(6, "0"));
  if (result > u64Max) throw new DisplayError(`${label} is out of range.`);
  return result;
}

export function slippageBps(value: string, side: Side = "buy"): bigint {
  const match = /^(\d{1,3})(?:\.(\d{1,2}))?%?$/.exec(value.trim());
  if (!match) throw new DisplayError("Enter max slippage as a percent with at most two decimal places.");
  const basisPoints = BigInt(match[1]) * 100n + BigInt((match[2] ?? "").padEnd(2, "0"));
  if (basisPoints > 10_000n) throw new DisplayError("Max slippage cannot exceed 100%.");
  if (side === "sell" && basisPoints === 10_000n) throw new DisplayError("Sell slippage must be less than 100%.");
  return basisPoints;
}

export function format(value: bigint, decimals = 6, currency = false): string {
  const divisor = 10n ** BigInt(decimals);
  const abs = value < 0n ? -value : value;
  const fraction = (abs % divisor).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${value < 0n ? "-" : ""}${currency ? "$" : ""}${(abs / divisor).toLocaleString("en-US")}${fraction ? "." + fraction : ""}`;
}

export function scenarioPair(label: string) {
  return /^([A-Z0-9]+)\s*\/\s*([A-Z0-9]+)(?:\s+SCN)?$/i.exec(label.trim());
}

export function strikePrice(value: bigint, label: string) {
  const quote = scenarioPair(label)?.[2].toUpperCase();
  const suffix = quote ?? (label.includes("/") ? label.trim().replace(/\s+SCN$/i, "") : "");
  return format(value, 6, quote === "USD") + (suffix && quote !== "USD" ? ` ${suffix}` : "");
}

export function exact(value: Rational): string {
  return `${value.numerator}/${value.denominator}`;
}

export function percent(value: Rational): string {
  const magnitude = value.numerator < 0n ? -value.numerator : value.numerator;
  const rounded = (magnitude * 10_000n + value.denominator / 2n) / value.denominator;
  const scaled = value.numerator < 0n ? -rounded : rounded;
  return format(scaled, 2) + "%";
}

export function hex32(value: string): Uint8Array {
  const text = value.trim();
  if (!/^[\da-f]{64}$/i.test(text)) throw new DisplayError("Scenario root must contain 64 hex characters.");
  return Uint8Array.from(text.match(/../g)!, (byte) => Number.parseInt(byte, 16));
}

export function canonicalHex32(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    return Array.from(hex32(value), (byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch {
    return null;
  }
}

export function statusAt(group: Pick<GroupSummary, "status" | "expiry">, clock: bigint): Status {
  return group.status === "Open" && clock >= group.expiry ? "Frozen" : group.status;
}

export function intervalLabel(lower: bigint | null, upper: bigint | null, label: string): string {
  if (lower === null) return upper === null ? "All prices" : `${strikePrice(upper, label)} or below`;
  return `Above ${strikePrice(lower, label)}${upper === null ? "" : ` through ${strikePrice(upper, label)}`}`;
}

export function intervals(strikes: readonly bigint[], label: string): string[] {
  return Array.from({ length: strikes.length + 1 }, (_, index) =>
    intervalLabel(strikes[index - 1] ?? null, strikes[index] ?? null, label));
}
