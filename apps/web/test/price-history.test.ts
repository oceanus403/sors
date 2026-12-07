import assert from "node:assert/strict";
import { test } from "node:test";
import { PublicKey } from "@solana/web3.js";
import { getSorsIdl, projectPrices, SORS_PROGRAM_ID } from "@sors/sdk";
import { readPriceHistory } from "../src/lib/price-history.ts";
import type { Connection } from "@solana/web3.js";

const group = { address: PublicKey.default, strikes: [150_000_000n], b: 1_000_000n };
const discriminator = (name: string) => Buffer.from(getSorsIdl().events!.find((event) => event.name === name)!.discriminator);
const opened = Buffer.concat([discriminator("GroupOpened"), group.address.toBuffer(), Buffer.alloc(16)]);
function trade(isBuy: boolean, amount: bigint) {
  const fields = Buffer.alloc(35);
  fields.writeUInt8(Number(isBuy), 0);
  fields.writeUInt16LE(1, 1);
  fields.writeBigUInt64LE(amount, 3);
  return Buffer.concat([discriminator("Traded"), group.address.toBuffer(), Buffer.alloc(32), fields]);
}
function fixture(events: readonly Buffer[], missingSlot?: number) {
  return {
    getSignaturesForAddress: async () => events.map((_, i) => ({ signature: String(i), slot: i, err: null, memo: null })).reverse(),
    getParsedTransaction: async (signature: string) => {
      const slot = Number(signature);
      if (slot === missingSlot) return null;
      return { slot, blockTime: 100 + slot, meta: { err: null, logMessages: [
        `Program ${SORS_PROGRAM_ID} invoke [1]`, `Program data: ${events[slot].toString("base64")}`, `Program ${SORS_PROGRAM_ID} success`,
      ] } } as Awaited<ReturnType<Connection["getParsedTransaction"]>>;
    },
  };
}

test("reconstructs only observed post-trade prices in chronological order from finalized Sors logs", async () => {
  const result = await readPriceHistory(fixture([opened, trade(true, 500_000n), trade(false, 200_000n)]), SORS_PROGRAM_ID, group);
  assert.equal(result.status, "available");
  const expected = [500_000n, 300_000n].map((q) => projectPrices([q, 0n], group.b));
  assert.deepEqual(result.points.map((point) => [point.signature, point.slot, point.timestamp]), [["1", 1, 101], ["2", 2, 102]]);
  assert.deepEqual(result.points.map((point) => point.prices[0]), expected.map((p) => ({ numerator: p.numerators[0], denominator: p.denominator })));
});

test("history is unavailable for sparse, incomplete or foreign-program logs", async () => {
  const buy = trade(true, 1n);
  for (const rpc of [fixture([opened, buy]), fixture([buy, buy]), fixture([opened, buy, buy], 1)]) {
    assert.deepEqual(await readPriceHistory(rpc, SORS_PROGRAM_ID, group), { status: "unavailable" });
  }
  assert.deepEqual(await readPriceHistory(fixture([opened, buy, buy]), PublicKey.default, group), { status: "unavailable" });
});
