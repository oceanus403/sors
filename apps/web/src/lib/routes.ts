import type { PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import { useSyncExternalStore } from "react";
import type { TradeEntry } from "./order-sheet";

export const routes = {
  Markets: "/", History: "/markets/history", Convert: "/convert", Liquidity: "/liquidity", Portfolio: "/portfolio",
  "Create market": "/markets/new", Inspect: "/inspect",
} as const;

export function isMarketView(name: ReturnType<typeof readRoute>["name"]) {
  return name === "Market" || name === "Liquidity" || name === "Convert" || name === "Inspect";
}

function marketAddress(value: string | null): string | null {
  if (!value) return null;
  try { return bs58.decode(value).length === 32 ? value : null; } catch { return null; }
}

export function readRoute(url: URL) {
  const route = url.hash.startsWith("#/") ? url.hash.slice(1) : "/";
  const query = route.indexOf("?");
  const path = query < 0 ? route : route.slice(0, query);
  const pathname = path.replace(/\/$/, "") || "/";
  const params = new URLSearchParams(query < 0 ? "" : route.slice(query + 1));
  const mask = params.get("mask");
  const initialMask = mask && /^[1-9]\d{0,2}$/.test(mask) ? Number(mask) : undefined;
  const name = (Object.keys(routes) as (keyof typeof routes)[]).find((key) => routes[key] === pathname);
  if (name) {
    const market = marketAddress(params.get("market"));
    return { name, market, ...(name === "Convert" && market && initialMask ? { initialMask } : {}),
      ...(!market && (name === "Convert" || name === "Liquidity" || name === "Inspect") && params.get("status") === "other"
        ? { otherMarkets: true } : {}) };
  }
  const address = /^\/markets\/([^/]+)$/.exec(pathname)?.[1];
  const market = marketAddress(address ?? null);
  const interval = params.get("interval");
  const direction = params.get("side") ?? "buy";
  const trade: TradeEntry | undefined = interval !== null && /^[0-7]$/.test(interval) &&
    (direction === "buy" || direction === "sell") ? { atom: Number(interval), direction } : undefined;
  return {
    name: market ? "Market" as const : "Not found" as const, market,
    ...(market && initialMask ? { initialMask } : {}),
    ...(market && trade ? { trade } : {}),
  };
}

export function marketPath(address: PublicKey, mask?: number) {
  return "/markets/" + address.toBase58() + (mask === undefined ? "" : `?mask=${mask}`);
}

export function marketTradePath(address: PublicKey, { atom, direction }: TradeEntry) {
  return `${marketPath(address)}?interval=${atom}&side=${direction}`;
}

const href = () => window.location.href;
function subscribe(listener: () => void) {
  window.addEventListener("popstate", listener);
  window.addEventListener("hashchange", listener);
  return () => {
    window.removeEventListener("popstate", listener);
    window.removeEventListener("hashchange", listener);
  };
}

export function navigate(path: string) {
  const hash = "#" + path;
  if (window.location.hash === hash) return;
  window.history.pushState(null, "", hash);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

export function useRoute() {
  return readRoute(new URL(useSyncExternalStore(subscribe, href)));
}
