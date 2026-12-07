import { BorshCoder, EventParser } from "@anchor-lang/core";
import { getSorsIdl, maskIndices, projectPrices, validateTradeMask } from "@sors/sdk";
import type { Connection, PublicKey } from "@solana/web3.js";
import type { Group, Rational } from "../protocol";

type Point = { signature: string; slot: number; timestamp: number; prices: Rational[] };
type History = { status: "unavailable" } | { status: "available"; points: Point[] };
type HistoryRpc = Pick<Connection, "getSignaturesForAddress" | "getParsedTransaction">;
const unavailable = { status: "unavailable" } as const;
const coder = new BorshCoder(getSorsIdl());

export async function readPriceHistory(connection: HistoryRpc, programId: PublicKey, group: Pick<Group, "address" | "strikes" | "b">): Promise<History> {
  const signatures = await connection.getSignaturesForAddress(group.address, { limit: 40 }, "finalized");
  const parser = new EventParser(programId, coder);
  const n = group.strikes.length + 1;
  const q = Array<bigint>(n).fill(0n);
  const points: Point[] = [];
  let opened = false;
  for (const signature of [...signatures].reverse()) {
    if (signature.err) continue;
    const tx = await connection.getParsedTransaction(signature.signature, { commitment: "finalized", maxSupportedTransactionVersion: 0 });
    const logs = tx?.meta?.logMessages;
    if (!tx || !logs?.length || tx.meta?.err || tx.slot !== signature.slot || logs.some((log) => /^Log truncated/.test(log))) return unavailable;
    try {
      for (const event of parser.parseLogs(logs)) {
        if (event.data.group?.toString() !== group.address.toBase58()) continue;
        if (event.name === "GroupOpened") {
          if (opened) return unavailable;
          opened = true;
        }
        if (event.name !== "Traded") continue;
        if (!opened || tx.blockTime == null) return unavailable;
        const amount = BigInt(event.data.amount.toString());
        validateTradeMask(event.data.mask, n);
        if (amount <= 0n) return unavailable;
        for (const atom of maskIndices(event.data.mask, n)) q[atom] += event.data.is_buy ? amount : -amount;
        const prices = projectPrices(q, group.b);
        points.push({ signature: signature.signature, slot: tx.slot, timestamp: tx.blockTime,
          prices: prices.numerators.slice(0, n).map((numerator) => ({ numerator, denominator: prices.denominator })) });
      }
    } catch {
      return unavailable;
    }
  }
  return points.length < 2 ? unavailable : { status: "available", points };
}
