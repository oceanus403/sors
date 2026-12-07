import type { GroupSummary } from "../protocol";
import { scenarioPair, strikePrice } from "../units.ts";

const expiryFormat = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long", day: "numeric" });
const expiryWithYear = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long", day: "numeric", year: "numeric" });

export function marketTicker(label: string) {
  return /^(BTC|ETH|SOL)\b/i.exec(label)?.[0].toUpperCase();
}

export function matchesMarketSearch(group: Pick<GroupSummary, "label" | "expiry" | "strikes"> & { address: string | GroupSummary["address"] }, search: string) {
  const query = search.trim().toLowerCase();
  return !query || [marketTitle(group), group.label, typeof group.address === "string" ? group.address : group.address.toBase58()]
    .some((value) => value.toLowerCase().includes(query));
}

export function marketExpiry(expiry: bigint) {
  const millis = expiry * 1000n;
  return millis >= 0n && millis <= 8_640_000_000_000_000n ? new Date(Number(millis)) : null;
}

export function marketTitle({ label, expiry, strikes }: Pick<GroupSummary, "label" | "expiry" | "strikes">,
  currentYear = new Date().getUTCFullYear(), style: "question" | "compact" | "undated" = "question") {
  const name = label.trim();
  const pair = scenarioPair(name);
  const asset = pair ? (pair[2].toUpperCase() === "USD" ? pair[1].toUpperCase() : `${pair[1].toUpperCase()}/${pair[2].toUpperCase()}`)
    : name === "U09-DEMO" ? "the Devnet sample asset" : name.replace(/(?:^|\s+)SCN$/i, "").trim() || "the underlying asset";
  const date = marketExpiry(expiry);
  const day = date && (date.getUTCFullYear() === currentYear ? expiryFormat : expiryWithYear).format(date);
  if (style !== "question") {
    const position = strikes.length === 1 ? `${asset} above ${strikePrice(strikes[0], label)}` : asset;
    return style === "compact" && day ? `${position} · ${day}` : position;
  }
  const when = day ? " on " + day : " at expiry";
  return strikes.length === 1
    ? `Will ${asset} be above ${strikePrice(strikes[0], label)}${when}?`
    : `What will ${asset} trade at${when}?`;
}
