import { maximumLiability } from "@sors/sdk";
import type { Group, Protocol } from "../protocol";
import { statusAt } from "../units.ts";

type AnalyticsMarket = Pick<Group, "status" | "expiry" | "vault" | "winningSupply"> & { l: readonly bigint[] };

export function aggregateAnalytics(markets: readonly (AnalyticsMarket | null)[], clock: bigint | null) {
  if (clock === null || markets.some((market) => market === null)) return null;
  const counts = { Funding: 0, Open: 0, Frozen: 0, Resolved: 0, Canceled: 0 };
  let vault = 0n, reserve = 0n, sharedBacking = 0n, independentBacking = 0n;
  for (const market of markets) {
    if (!market) return null;
    const status = statusAt(market, clock);
    counts[status]++;
    vault += market.vault;
    if (status === "Resolved") reserve += market.winningSupply;
    else if (status !== "Canceled") {
      const backing = maximumLiability(market.l);
      reserve += backing;
      sharedBacking += backing;
      independentBacking += market.l.reduce((sum, value) => sum + value, 0n);
    }
  }
  return { counts, vault, reserve, sharedBacking, independentBacking };
}

type AnalyticsSource = Pick<Protocol, "listAnalyticsMarkets" | "clock">;
const inFlight = new WeakMap<AnalyticsSource, Promise<ReturnType<typeof aggregateAnalytics>>>();

export function readAnalytics(protocol: AnalyticsSource) {
  const existing = inFlight.get(protocol);
  if (existing) return existing;
  const scan = Promise.allSettled([protocol.clock(), protocol.listAnalyticsMarkets()])
    .then(([clock, markets]) => clock.status === "fulfilled" && markets.status === "fulfilled"
      ? aggregateAnalytics(markets.value, clock.value) : null)
    .finally(() => { inFlight.delete(protocol); });
  inFlight.set(protocol, scan);
  return scan;
}
