import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@solana/web3.js";
import { SorsAddresses, SORS_PROGRAM_ID } from "@sors/sdk";
import { aggregateAnalytics } from "../src/lib/analytics.ts";
import { generateScenario, importScenario, reviewCreateMarket } from "../src/lib/create-market.ts";
import { quoteDraft } from "../src/lib/hooks/use-trade-draft.ts";
import { inspectMarket } from "../src/lib/inspect.ts";
import { marketRiskRows } from "../src/lib/market-risk.ts";
import { marketTicker, marketTitle, matchesMarketSearch } from "../src/lib/market-title.ts";
import { readPortfolio } from "../src/lib/portfolio.ts";
import { buyCollateralStatus } from "../src/lib/queries.ts";
import { loadScenarioBackup, saveScenarioBackup } from "../src/lib/scenario-backup.ts";
import { marketPath, readRoute, routes } from "../src/lib/routes.ts";
import { explorerUrl, readWalletSol, shortAddress } from "../src/lib/wallet-state.ts";
import { connectProtocol } from "../src/sdk.ts";
import type { Connection } from "@solana/web3.js";
import type { Group, GroupSummary } from "../src/protocol";

const address = Keypair.generate().publicKey;

test("asset filters recognize tickers only at a word boundary", () => {
  assert.deepEqual(["ETHFI", "ether", "eth/USD SCN", "BTC", "SOL-USDC", "SOL2"].map(marketTicker),
    [undefined, undefined, "ETH", "BTC", "SOL", undefined]);
});

test("market search accepts natural titles, exact on-chain labels and addresses", () => {
  const group: GroupSummary = { address, creator: address, label: "SOL/USD SCN", strikes: [150_000_000n], expiry: 0n, status: "Open" };
  assert.equal(matchesMarketSearch(group, " Will SOL be above $150 "), true);
  assert.equal(matchesMarketSearch(group, "sol/usd scn"), true);
  assert.equal(matchesMarketSearch(group, address.toBase58()), true);
  assert.equal(matchesMarketSearch(group, "ETH/USD SCN"), false);
  assert.doesNotMatch(marketTitle(group), /SCN/);
});

test("matches the approved routes and canonical market addresses", () => {
  for (const [name, path] of Object.entries(routes)) {
    assert.equal(readRoute(new URL("https://app.example/hosted/app/#" + path)).name, name);
  }
  assert.deepEqual(readRoute(new URL("https://app.example/hosted/app/#" + marketPath(address))), { name: "Market", market: address.toBase58() });
  assert.equal(readRoute(new URL("https://app.example/#/convert?market=" + address)).market, address.toBase58());
  assert.deepEqual(readRoute(new URL("https://app.example/#/convert?market=" + address + "&mask=3")),
    { name: "Convert", market: address.toBase58(), initialMask: 3 });
  assert.equal(readRoute(new URL("https://app.example/#/markets/not-an-address")).name, "Not found");
  assert.equal(readRoute(new URL("https://app.example/hosted/app/")).name, "Markets");
});

test("derives natural UTC questions without exposing SCN and includes the year only when needed", () => {
  assert.equal(marketTitle({ label: "SOL/USD SCN", expiry: 432_000n, strikes: [150_000_001n] }, 1970),
    "Will SOL be above $150.000001 on January 6?");
  assert.equal(marketTitle({ label: "ETH/USD", expiry: 3_024_000n, strikes: [1n, 2n] }, 1970),
    "What will ETH trade at on February 5?");
  assert.equal(marketTitle({ label: "U09-DEMO", expiry: 0n, strikes: [150_000_001n] }, 2026),
    "Will the Devnet sample asset be above 150.000001 on January 1, 1970?");
  assert.equal(marketTitle({ label: "BTC/EUR SCN", expiry: 432_000n, strikes: [90_000_000_000n] }, 1970),
    "Will BTC/EUR be above 90,000 EUR on January 6?");
  assert.equal(marketTitle({ label: "BTC/EUR", expiry: 432_000n, strikes: [1n, 2n] }, 1970),
    "What will BTC/EUR trade at on January 6?");
  assert.equal(marketTitle({ label: "BTC/EUR-REF", expiry: 432_000n, strikes: [1n, 2n] }, 1970),
    "What will BTC/EUR-REF trade at on January 6?");
});

test("compact portfolio titles preserve the threshold, currency and UTC expiry", () => {
  assert.equal(marketTitle({ label: "BTC/EUR SCN", expiry: 432_000n, strikes: [90_000_000_000n] }, 1970, "compact"),
    "BTC/EUR above 90,000 EUR · January 6");
  assert.equal(marketTitle({ label: "ETH/USD", expiry: 3_024_000n, strikes: [1n, 2n] }, 2026, "compact"),
    "ETH · February 5, 1970");
  assert.equal(marketTitle({ label: "SOL/USD SCN", expiry: 432_000n, strikes: [150_000_001n] }, 1970, "undated"),
    "SOL above $150.000001");
});

test("scenario generation and import bind the proof to the reviewed PDA and expiry", async () => {
  const pda = new SorsAddresses().group(address, 9n).address;
  const draft = { id: 9n, label: "SOL/USD SCN", expiry: 300n, strikes: [2n], b: 1_000_000n, feeBps: 20n };
  const scenario = generateScenario(pda, draft.expiry, [1n, 2n], 1);
  const protocol = { groupAddress: async () => pda, hasGroup: async () => false };
  const { group, params } = await reviewCreateMarket(protocol, address, draft, 100n, scenario);
  assert(group.equals(pda));
  assert.equal(params.leafIndex, 1);
  assert.throws(() => importScenario(address, draft.expiry, scenario));
  assert.throws(() => importScenario(pda, draft.expiry + 1n, scenario));
  assert.throws(() => importScenario(pda, draft.expiry + 1n, { ...scenario, expiry: (draft.expiry + 1n).toString() }), /do not match the root/);
  assert.throws(() => importScenario(pda, draft.expiry, { ...scenario, price: "3" }));
  assert.throws(() => importScenario(pda, draft.expiry, { ...scenario, observations: [{ ...scenario.observations[0], price: "3" }, scenario.observations[1]] }), /do not match the root/);
  await assert.rejects(reviewCreateMarket({ ...protocol, hasGroup: async () => true }, address, draft, 100n, scenario), /already exists/);
});

test("a mixed-format scenario root round-trips through import and settlement", () => {
  const expiry = 300n;
  const scenario = generateScenario(address, expiry, [1n, 2n], 1);
  const fixture = { ...scenario, root: ` \t${scenario.root.toUpperCase()}\n`, expect: { root: "untrusted metadata" } };
  const imported = importScenario(address, expiry, fixture);
  assert.equal(imported.canonicalRoot, scenario.root);
  assert.equal(Buffer.from(imported.root).toString("hex"), scenario.root);
  const protocol = connectProtocol({} as Connection);
  const commitment = { address, expiry, root: imported.canonicalRoot, depth: imported.depth, leafIndex: imported.leafIndex };
  assert.deepEqual(imported.scenario, scenario);
  assert.deepEqual(protocol.inspectProof(commitment, JSON.parse(JSON.stringify(imported.scenario))), { price: 2n, siblings: scenario.siblings });
  assert.deepEqual(protocol.inspectProof(commitment, fixture), { price: 2n, siblings: scenario.siblings });
});

test("a depth-16 scenario backs up only the selected proof and remains available after validation", () => {
  const expiry = 300n;
  const first = generateScenario(address, expiry, new Array<bigint>(2 ** 16).fill(2n), 65_535);
  assert(Buffer.byteLength(JSON.stringify(first)) > 5 * 1024 ** 2);
  const second = generateScenario(address, expiry, [3n], 0);
  const values = new Map<string, string>();
  const storage = () => ({
    setItem: (key: string, value: string) => {
      assert(Buffer.byteLength(value) < 2_048);
      values.set(key, value);
    },
    getItem: (key: string) => values.get(key) ?? null,
  });
  const commitment = { address, expiry, root: first.root, depth: first.depth, leafIndex: first.leaf_index };
  saveScenarioBackup(first, storage);
  saveScenarioBackup(second, storage);
  const backup = loadScenarioBackup(commitment, storage);
  assert(backup && typeof backup === "object" && !("observations" in backup));
  assert.deepEqual(connectProtocol({} as Connection).inspectProof(commitment, backup), { price: 2n, siblings: first.siblings });
  assert.deepEqual(loadScenarioBackup(commitment, storage), backup);
  assert.equal(loadScenarioBackup({ ...commitment, address: Keypair.generate().publicKey }, storage), null);
  assert.throws(() => saveScenarioBackup(first, () => ({ setItem: () => { throw new Error("quota"); } })), /Keep the downloaded scenario file/);
});

test("analytics does not impute missing data and separates live backing from winning supply", () => {
  const open = { status: "Open", expiry: 10n, l: [7n, 3n], vault: 20n, winningSupply: 0n } as const;
  const groups = [{ ...open, l: [...open.l] }, { ...open, status: "Resolved", l: [7n, 3n], winningSupply: 2n }] as const;
  assert.equal(aggregateAnalytics([groups[0], null], 10n), null);
  const result = aggregateAnalytics(groups, 10n);
  assert.equal(result?.counts.Frozen, 1);
  assert.equal(result?.reserve, 9n);
  assert.equal(result?.independentBacking, 10n);
});

test("draft quote delegates exact units and disables expiry and unaffordable execution", () => {
  const group = { status: "Open", expiry: 100n, q: [0n, 0n], inventory: { collateral: 1n, atoms: [0n, 0n], shares: 0n } } as Group;
  const protocol = { quote: (_group: Group, side: string, mask: number, amount: bigint, tolerance: bigint) => {
    assert.deepEqual([side, mask, amount, tolerance], ["buy", 1, 3n, 50n]);
    return { gross: 2n, fee: 0n, cash: 2n, limit: 2n, average: { numerator: 2n, denominator: 3n }, impact: { numerator: 0n, denominator: 1n } };
  } };
  const draft = { side: "buy", mask: 1, quantity: "0.000003", slippage: "0.5%" } as const;
  assert.deepEqual(quoteDraft(group, protocol, 99n, draft)?.payoff, [3n, 0n]);
  assert.equal(quoteDraft(group, protocol, 99n, draft)?.ready, false);
  assert.equal(quoteDraft(group, protocol, 100n, draft), null);
  assert.equal(quoteDraft(group, protocol, 99n, { ...draft, mask: 3 }), null);
});

test("buy review requires quoted cash including fees, not the slippage cap", () => {
  const quote = { gross: 10n, fee: 1n, cash: 11n, limit: 12n, average: { numerator: 10n, denominator: 1n },
    impact: { numerator: 0n, denominator: 1n } };
  const group = { status: "Open", expiry: 100n, q: [0n, 0n], inventory: { collateral: 11n, atoms: [0n, 0n], shares: 0n } } as Group;
  assert.equal(buyCollateralStatus(10n, quote), "insufficient");
  assert.equal(buyCollateralStatus(11n, quote), "below-limit");
  assert.equal(buyCollateralStatus(12n, quote), "sufficient");
  assert.equal(quoteDraft(group, { quote: () => quote }, 99n, { side: "buy", mask: 1, quantity: "0.000001", slippage: "5%" })?.ready, true);
});

test("wallet reads confirmed SOL in lamports, and receipt history keeps only terminal signatures", async () => {
  const addressText = address.toBase58();
  assert.equal(shortAddress(addressText), addressText.slice(0, 4) + "…" + addressText.slice(-4));
  assert.equal(explorerUrl("localnet", "address", addressText), null);
  assert.equal(new URL(explorerUrl("devnet", "address", addressText)!).pathname, "/address/" + addressText);
  assert.equal(await readWalletSol({ getBalance: async (owner, commitment) => {
    assert(owner.equals(address));
    assert.equal(commitment, "confirmed");
    return 1;
  } }, address), 1n);
});

test("portfolio scopes reads to the owner and canonical program and distinguishes a known empty inventory", async () => {
  const filters: string[] = [];
  const result = await readPortfolio({
    getProgramAccounts: (async (program: typeof SORS_PROGRAM_ID, config: { filters: { memcmp: { bytes: string } }[] }) => {
      assert(program.equals(SORS_PROGRAM_ID));
      filters.push(config.filters[0].memcmp.bytes);
      return [];
    }) as unknown as Parameters<typeof readPortfolio>[0]["getProgramAccounts"],
    getTokenAccountsByOwner: async (owner, filter, commitment) => {
      assert(owner.equals(address));
      assert("programId" in filter);
      assert.equal(commitment, "confirmed");
      return { context: { slot: 45 }, value: [] };
    },
  }, SORS_PROGRAM_ID, address);
  assert.deepEqual(result, { slot: 45, positions: [] });
  assert.equal(new Set(filters).size, 2);
});

test("inspector derives identifiers with the SDK and does not publish resolved AMM prices", () => {
  const state = { creator: address, n: 2, atom_init_mask: 3, root: new Uint8Array(32), depth: 0, leaf_index: 0, expiry: 50n, status: "Resolved" };
  const addresses = new SorsAddresses(SORS_PROGRAM_ID);
  const group = addresses.group(address, 1n).address;
  const result = inspectMarket({ address: group, state: state as Group["source"]["state"] }, SORS_PROGRAM_ID);
  assert(result.atoms[1].mint.equals(addresses.atomMint(group, 1).address));
  assert(result.vault.equals(addresses.vault(group)));
  assert.equal(result.projection, null);
});

test("market Details uses exact tracked liabilities, loss bound and free collateral", () => {
  const group = { label: "BTC/USD", strikes: [90_000_000_000n], l: [500_001n, 2_000_005n],
    liability: 2_000_005n, reserve: 1_000_001n, free: 3_000_009n };
  const amounts = [
    ["$90,000 or below", "0.500001 tUSDC"],
    ["Above $90,000", "2.000005 tUSDC"],
    ["Max liability", "2.000005 tUSDC"],
    ["Max AMM loss", "1.000001 tUSDC"],
    ["Free collateral", "3.000009 tUSDC"],
  ];
  for (const phase of ["Open", "Frozen"] as const) {
    assert.deepEqual(marketRiskRows(group, phase), [...amounts, ["LP capital", "Locked"]]);
  }
  for (const phase of ["Funding", "Canceled"] as const) {
    assert.deepEqual(marketRiskRows(group, phase), amounts);
  }
  assert.deepEqual(marketRiskRows({ ...group, liability: 400_000n }, "Resolved"),
    amounts.map(([label, value]) => [label, label === "Max liability" ? "0.4 tUSDC" : value]));
});
