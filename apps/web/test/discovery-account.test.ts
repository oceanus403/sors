import assert from "node:assert/strict";
import { test } from "node:test";
import { BN, BorshCoder } from "@anchor-lang/core";
import { decodeGroup, getSorsIdl, projectPrices, SORS_PROGRAM_ID } from "@sors/sdk";
import { decodeListing, discoveryProgram, listingParams } from "../src/lib/discovery-account.ts";

test("the sliced Group decoder matches Anchor fixtures and the SDK price", async () => {
  const idl = getSorsIdl();
  const coder = new BorshCoder(idl);
  const [, params] = listingParams(discoveryProgram) as [string, { dataSlice: { length: number }; filters: unknown[] }];
  assert.equal(discoveryProgram, idl.address);
  assert.deepEqual(params.filters, [
    { dataSize: 326 },
    { memcmp: { offset: 0, encoding: "base64", bytes: Buffer.from(idl.accounts!.find(({ name }) => name === "Group")!.discriminator).toString("base64") } },
  ]);
  for (const [status, n, sign] of [["Funding", 8, 0], ["Open", 2, 1], ["Open", 2, -1], ["Open", 2, 5], ["Frozen", 3, 0], ["Resolved", 2, 0], ["Canceled", 2, 0]] as const) {
    const label = Buffer.from("BTC/USD SCN");
    const bytes = await coder.accounts.encode("Group", {
      version: 1, bump: 255, status: { [status]: {} }, n, fee_bps: 20, depth: 1,
      atom_init_mask: 3, lp_mint_bump: 244, atom_mint_bumps: Array(8).fill(0),
      asset_label_len: label.length, asset_label: [...label, 0], creator: SORS_PROGRAM_ID, group_id: new BN(1234),
      expiry: new BN("12345678901"), strikes: Array.from({ length: 7 }, (_, i) => new BN(i + 1).mul(new BN("123456789012"))),
      b: new BN(4_000_000), root: Array(32).fill(17), leaf_index: 1,
      q: Array.from({ length: 8 }, (_, i) => new BN(i === 1 ? sign * 1_000_000 : 0)), l: Array(8).fill(new BN(0)),
      winner: status === "Resolved" ? 1 : null, terminal_price: status === "Resolved" ? new BN(150) : null,
    });
    const anchor = decodeGroup(bytes);
    const slice = bytes.subarray(0, params.dataSlice.length);
    const { above, ...listing } = decodeListing(slice);
    assert.deepEqual(listing, {
      label: Buffer.from(anchor.asset_label.slice(0, anchor.asset_label_len)).toString(),
      status: anchor.status, expiry: anchor.expiry, strikes: anchor.strikes.slice(0, anchor.n - 1),
    });
    if (n === 2 && status === "Open") {
      const prices = projectPrices(anchor.q.slice(0, n), anchor.b);
      assert.equal(above!.numerator * prices.denominator, prices.numerators[1] * above!.denominator);
    } else assert.equal(above, null);
    assert.throws(() => decodeListing(slice.subarray(1)), /Invalid market listing account/);
    assert.equal(bytes.length, status === "Resolved" ? 326 : 317);
  }
});
