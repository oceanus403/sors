import AxeBuilder from "@axe-core/playwright";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { buildTransaction, connectSors, decodeSorsAccount, quoteTrade, SorsInstructions, tradeSlippageLimit } from "@sors/sdk";
import { Keypair, LAMPORTS_PER_SOL, SystemProgram, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { isTransactionSignature } from "../../apps/web/src/lib/pending-submission";
import { slippageError } from "../../apps/web/test/idl-errors";
import { connectWallet, installWallet } from "./wallet";

const devnetKey = process.env.SORS_BROWSER_DEVNET_KEYPAIR;
const rpcUrl = devnetKey ? process.env.VITE_DEVNET_RPC : process.env.VITE_LOCALNET_RPC;
const network = devnetKey ? "devnet" : "localnet";
const badge = devnetKey ? "Solana Devnet" : "Localnet";
const disclosure = "This market settles to a committed scenario price, not an observed market price or an external oracle.";
const protocol = new SorsInstructions();
const cluster = () => connectSors(devnetKey ? { network: "devnet", rpcUrl } : {
  network: "localnet", rpcUrl, expectedGenesisHash: process.env.VITE_LOCALNET_GENESIS_HASH!,
});

async function menu(page: Page, name: string) {
  await page.getByRole("button", { name: "Navigation" }).click();
  await page.getByRole("menuitem", { name, exact: true }).click();
}

async function dismissReceipt(page: Page) {
  const dismiss = page.getByRole("button", { name: "Dismiss", exact: true });
  if (await dismiss.count()) await dismiss.click();
}

async function clearReceipts(page: Page) {
  const dismiss = page.getByRole("button", { name: "Dismiss", exact: true });
  await expect(dismiss).toBeVisible();
  while (await dismiss.count()) await dismiss.click();
  await expect(page.getByText("Confirmed", { exact: true })).toHaveCount(0);
}

async function review(page: Page, action: string | RegExp) {
  await dismissReceipt(page);
  await page.getByRole("button", { name: action, exact: true }).click();
  const dialog = page.getByRole("dialog").filter({ has: page.getByRole("button", { name: "Confirm", exact: true }) });
  await expect(dialog.getByText(disclosure, { exact: true })).toBeVisible();
  await expect(dialog.getByText(badge, { exact: true })).toBeVisible();
  if (action === "Review request") await expect(dialog).toHaveAccessibleName("Get tUSDC");
  return dialog;
}

async function request(page: Page, action: string | RegExp) {
  const dialog = await review(page, action);
  if (action === "Review sell") {
    await expect(dialog.getByText("Rounding", { exact: true }).locator("..").getByText("Proceeds down", { exact: true })).toBeVisible();
  }
  await dialog.getByRole("button", { name: "Confirm", exact: true }).click();
  await expect(page.getByText("Confirmed", { exact: true })).toBeVisible({ timeout: 45_000 });
  const text = await page.getByText(/^Transaction signature: /).textContent();
  const signature = text?.replace(/^Transaction signature: /, "").trim();
  expect(signature).toBeTruthy();
  expect(isTransactionSignature(signature!)).toBe(true);
  console.log(`${action}: ${signature}`);
  return signature!;
}

function collectErrors(page: Page) {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(`${message.text()} ${message.location().url}`);
  });
  page.on("request", (request) => { if (request.url().includes("wallet-icon.invalid")) errors.push("Remote wallet icon requested"); });
  return errors;
}

async function axe(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(result.violations).toEqual([]);
}

test("real wallet lifecycle: create, fund, trade, convert and settle", async ({ page }) => {
  const { connection } = await cluster();
  const wallet = devnetKey ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(await readFile(devnetKey, "utf8")))) : Keypair.generate();
  if (!devnetKey) {
    const block = await connection.getLatestBlockhash();
    const signature = await connection.requestAirdrop(wallet.publicKey, 2 * LAMPORTS_PER_SOL);
    expect((await connection.confirmTransaction({ ...block, signature }, "confirmed")).value.err).toBeNull();
  } else expect(await connection.getBalance(wallet.publicKey)).toBeGreaterThanOrEqual(0.2 * LAMPORTS_PER_SOL);
  const errors = collectErrors(page);
  await installWallet(page, wallet, network);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Markets", exact: true })).toBeVisible();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("DOM.enable");
  await cdp.send("CSS.enable");
  const { root } = await cdp.send("DOM.getDocument");
  await expect.poll(async () => {
    const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: "main h1" });
    const { fonts } = await cdp.send("CSS.getPlatformFontsForNode", { nodeId });
    return fonts.map(({ familyName, isCustomFont }) => ({ familyName, isCustomFont }));
  }).toEqual([{ familyName: "Inter", isCustomFont: true }]);
  await cdp.detach();
  const logo = page.getByRole("link", { name: "Sors markets" }).locator("img");
  await expect.poll(() => logo.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  const favicon = await page.locator('link[rel="icon"][type="image/svg+xml"]').getAttribute("href");
  expect(favicon).toBeTruthy();
  const icon = await page.request.get(new URL(favicon!, page.url()).href);
  expect(icon.ok()).toBe(true);
  expect(icon.headers()["content-type"]).toContain("image/svg+xml");
  await expect(page.locator("header").getByText(badge, { exact: true })).toHaveCount(1);
  await axe(page);
  if (!devnetKey) {
    const navigation = page.getByRole("button", { name: "Navigation" });
    await navigation.press("Enter");
    await expect(page.locator('[role="menuitem"][data-highlighted]')).toBeVisible();
    await axe(page);
    await page.keyboard.press("Escape");
  }
  await page.getByRole("button", { name: "Connect wallet", exact: true }).click();
  const walletDialog = page.getByRole("dialog", { name: "Connect wallet" });
  await expect(walletDialog.getByText(badge, { exact: true })).toBeVisible();
  await walletDialog.getByRole("button", { name: "Close", exact: true }).click();
  await connectWallet(page);
  await expect.poll(() => logo.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  await menu(page, "About tUSDC");
  const asset = page.getByRole("dialog", { name: "About tUSDC" });
  await expect(asset.getByText(badge, { exact: true })).toBeVisible();
  await expect(asset.getByText(/Not Circle USDC\. No monetary value\./)).toBeVisible();
  await expect(asset.getByText(protocol.addresses.testMint().address.toBase58())).toBeVisible();
  await asset.getByRole("button", { name: "Close" }).click();
  await menu(page, "Get tUSDC");
  if (!devnetKey && !await connection.getAccountInfo(protocol.addresses.config().address)) {
    await request(page, "Initialize deployment");
    await menu(page, "Get tUSDC");
  }
  await page.getByLabel("tUSDC quantity (up to 1,000)").fill("100");
  await request(page, "Review request");

  const groupId = randomBytes(6).readUIntLE(0, 6).toString();
  const address = protocol.addresses.group(wallet.publicKey, BigInt(groupId)).address;
  const now = (await connection.getAccountInfo(SYSVAR_CLOCK_PUBKEY))!.data.readBigInt64LE(32);
  const expiry = ((now + (devnetKey ? 230n : 95n)) / 60n + 1n) * 60n;
  const state = async () => decodeSorsAccount("Group", address, (await connection.getAccountInfo(address))!).state;
  await menu(page, "Create market");
  await page.getByLabel("Asset", { exact: true }).fill("BTC/USD SCN");
  await page.getByLabel("Group ID").fill(groupId);
  await page.getByLabel("Expiry (UTC)").fill(new Date(Number(expiry) * 1000).toISOString().slice(0, 16));
  if (!devnetKey) {
    await page.getByLabel("Strikes (comma-separated)").fill("110000,90000");
    await page.getByRole("button", { name: "Continue to scenario" }).click();
    await expect(page.getByRole("alert").filter({ hasText: /strikes/i })).toBeVisible();
    await expect(page.getByLabel("Strikes (comma-separated)")).toHaveValue("110000,90000");
    await expect(page.getByRole("button", { name: "Generate scenario" })).toHaveCount(0);
  }
  await page.getByLabel("Strikes (comma-separated)").fill("90000,110000");
  await page.getByRole("button", { name: "Continue to scenario" }).click();
  if (!devnetKey) {
    await expect(page.getByLabel("Asset", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await expect(page.getByLabel("Asset", { exact: true })).toHaveValue("BTC/USD SCN");
    await expect(page.getByLabel("Group ID", { exact: true })).toHaveValue(groupId);
    await expect(page.getByLabel("Expiry (UTC)")).toHaveValue(new Date(Number(expiry) * 1000).toISOString().slice(0, 16));
    await expect(page.getByLabel("Strikes (comma-separated)")).toHaveValue("90000,110000");
    await page.getByRole("button", { name: "Continue to scenario" }).click();
  }
  await page.getByLabel("Scenario prices (comma-separated)").fill("100000,120000");
  await page.getByRole("button", { name: "Generate scenario" }).click();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download scenario JSON" }).click();
  const scenario = await download;
  await page.getByRole("checkbox", { name: "Scenario saved" }).check();
  if (!devnetKey) {
    const dialog = await review(page, "Review market");
    await dialog.getByRole("button", { name: "Back" }).click();
    await expect(page.getByRole("button", { name: "Review market" })).toBeFocused();
  }
  await request(page, "Review market");
  await expect(page).toHaveURL(new RegExp(address.toBase58()));
  await expect(page.getByRole("heading", { level: 1 })).not.toContainText("SCN");
  expect((await state()).status).toBe("Funding");
  if (!devnetKey) {
    await menu(page, "Create market");
    await page.getByLabel("Asset", { exact: true }).fill("BTC/USD SCN");
    await page.getByLabel("Group ID").fill(groupId);
    await page.getByLabel("Expiry (UTC)").fill(new Date(Number(expiry) * 1000).toISOString().slice(0, 16));
    await page.getByLabel("Strikes (comma-separated)").fill("90000,110000");
    await page.getByRole("button", { name: "Continue to scenario" }).click();
    await expect(page.getByText("A market already exists for this group ID.", { exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Settlement scenario" })).toHaveCount(0);
    await expect(page.getByLabel("Group ID")).toHaveValue(groupId);
    await page.goto(`/#/liquidity?market=${address.toBase58()}`);
  }
  for (const range of [/Initialize \$90,000 or below/, /Initialize Above \$90,000 through \$110,000/, /Initialize Above \$110,000/]) {
    await request(page, range);
  }
  await expect(page.getByText("Required reserve", { exact: true })).toBeVisible();
  const open = page.getByRole("button", { name: "Open market", exact: true });
  await expect(open).toBeDisabled();
  if (!devnetKey) {
    await page.getByLabel("Deposit tUSDC quantity").fill("1");
    await request(page, "Deposit tUSDC");
    await expect(page.getByText("Your shares", { exact: true }).locator("..").getByText("1", { exact: true })).toBeVisible();
    await expect(open).toBeDisabled();
    await page.getByLabel("Shares", { exact: true }).fill("0.25");
    const withdrawal = await review(page, "Withdraw funding");
    await expect(withdrawal.getByText("Minimum receipt", { exact: true }).locator("..").getByText("0.25 tUSDC", { exact: true })).toBeVisible();
    await withdrawal.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(page.getByText("Confirmed", { exact: true })).toBeVisible();
    expect((await connection.getTokenSupply(protocol.addresses.lpMint(address).address)).value.amount).toBe("750000");
    await page.getByLabel("Deposit tUSDC quantity").fill("0.25");
    await request(page, "Deposit tUSDC");
  }
  await page.getByLabel("Deposit tUSDC quantity").fill(devnetKey ? "40" : "39");
  await request(page, "Deposit tUSDC");
  await request(page, "Open market");
  expect((await state()).status).toBe("Open");

  if (!devnetKey) {
    for (const [path, title, tab] of [["/convert", "Convert", "Convert"], ["/liquidity", "Liquidity", "Liquidity"], ["/inspect", "Inspect", "Details"]]) {
      const picker = await page.context().newPage();
      try {
        await picker.goto("/#" + path);
        await expect(picker.getByRole("heading", { level: 1, name: title, exact: true })).toBeVisible();
        await picker.locator(`a[href="#${path}?market=${address.toBase58()}"]`).click();
        await expect(picker).toHaveURL(new RegExp(`#${path}\\?market=${address.toBase58()}$`));
        await expect(picker.getByRole("tab", { name: tab, exact: true })).toHaveAttribute("aria-selected", "true");
      } finally {
        await picker.close();
      }
    }
    const discovery = await page.context().newPage();
    const discoveryErrors = collectErrors(discovery);
    await discovery.clock.setFixedTime(Number(now) * 1000);
    let releaseClock!: () => void;
    const clock = new Promise<void>((resolve) => { releaseClock = resolve; });
    let clockStarted!: () => void;
    const clockRequest = new Promise<void>((resolve) => { clockStarted = resolve; });
    await discovery.route(new URL(rpcUrl!).origin + "/**", async (route) => {
      const { id, method, params } = route.request().postDataJSON();
      if (method !== "getAccountInfo" || params[0] !== SYSVAR_CLOCK_PUBKEY.toBase58()) return route.continue();
      clockStarted();
      expect(params[1].dataSlice).toEqual({ offset: 32, length: 8 });
      const sample = await connection.getAccountInfo(SYSVAR_CLOCK_PUBKEY);
      expect(sample).not.toBeNull();
      const timestamp = Buffer.alloc(8);
      timestamp.writeBigInt64LE(expiry);
      await clock;
      await route.fulfill({ json: { jsonrpc: "2.0", id, result: { context: { slot: 1 }, value: {
        ...sample, owner: sample!.owner.toBase58(), data: [timestamp.toString("base64"), "base64"],
      } } } });
    });
    let releaseStyles!: () => void;
    const styles = new Promise<void>((resolve) => { releaseStyles = resolve; });
    const workspaceStyles = /\/assets\/workspace-app-[^/]+\.css$/;
    await discovery.route(workspaceStyles, async (route) => {
      await styles;
      await route.continue();
    });
    try {
      await discovery.goto("/");
      const card = discovery.locator(`a[href="#/markets/${address.toBase58()}"]`);
      await clockRequest;
      await expect(discovery.getByRole("status", { name: "Loading…" })).toBeVisible();
      await expect(card).toHaveCount(0);
      await expect(discovery.getByRole("combobox", { name: "Market status" })).toHaveText("Open");
      releaseClock();
      await expect(card).toHaveCount(0);
      await discovery.getByRole("combobox", { name: "Market status" }).click();
      await discovery.getByRole("option", { name: "Other", exact: true }).click();
      await expect(card.getByText("Frozen", { exact: true })).toBeVisible();
      await expect(discovery.locator('link[href*="workspace-app"][rel="stylesheet"]')).toHaveCount(0);
      const header = discovery.locator("header");
      const initialHeader = await header.boundingBox();
      const requested = discovery.waitForRequest(workspaceStyles);
      await card.click();
      await requested;
      const tabs = discovery.getByRole("tablist");
      await expect(tabs).toHaveCount(0);
      expect(await header.boundingBox()).toEqual(initialHeader);
      releaseStyles();
      await expect(tabs).toHaveCSS("display", "flex");
      expect(await header.boundingBox()).toEqual(initialHeader);
      expect(discoveryErrors).toEqual([]);
    } finally {
      releaseClock();
      releaseStyles();
      await discovery.close();
    }
  }

  await page.getByRole("tab", { name: "Ranges", exact: true }).click();
  await expect(page.getByText(disclosure, { exact: true })).toHaveCount(1);
  await expect(page.getByText("Max liability", { exact: true })).toHaveCount(0);
  await page.getByRole("tab", { name: "Details", exact: true }).click();
  const details = page.getByRole("tabpanel", { name: "Details" });
  for (const label of ["$90,000 or below", "Above $90,000 through $110,000", "Above $110,000", "Max liability"]) {
    await expect(details.getByText(label, { exact: true }).locator("..").getByText("0 tUSDC", { exact: true })).toBeVisible();
  }
  await expect(details.getByText("Max AMM loss", { exact: true }).locator("..").getByText("1.333334 tUSDC", { exact: true })).toBeVisible();
  await expect(details.getByText("Free collateral", { exact: true }).locator("..").getByText("40 tUSDC", { exact: true })).toBeVisible();
  await expect(details.getByText("LP capital", { exact: true }).locator("..").getByText("Locked", { exact: true })).toBeVisible();
  if (!devnetKey) await axe(page);
  await expect(page.getByText("Vault balance", { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Ranges", exact: true }).click();
  if (!devnetKey) {
    await expect(page.locator("#trade")).toHaveCount(0);
    const ranges = page.getByRole("group", { name: "Price ranges" }).getByRole("button");
    for (const range of await ranges.all()) await range.click();
    await expect(page.locator("#trade")).toHaveCount(0);
    const convert = page.getByRole("link", { name: "Convert whole set", exact: true });
    await expect(convert).toHaveAttribute("href", `#/convert?market=${address.toBase58()}&mask=7`);
    for (const range of await ranges.all()) await range.click();
  }
  await page.getByRole("button", { name: /Above \$90,000 through \$110,000/ }).click();
  await expect(page.getByLabel("Max slippage")).toHaveValue("1%");
  if (!devnetKey) {
    await clearReceipts(page);
    await page.setViewportSize({ width: 390, height: 844 });
    const range = page.getByRole("button", { name: /\$90,000 or below/ });
    await range.click();
    await page.evaluate(() => window.scrollTo(0, 0));
    const ticket = page.locator("#trade");
    await expect(ticket.getByText("Marginal price", { exact: true }).locator("..").getByText("66.67%", { exact: true })).toBeVisible();
    await expect(ticket.getByText(/^(Fee|Avg\. price|Rounding)$/)).toHaveCount(0);
    const mobileReview = ticket.getByRole("button", { name: "Review buy" });
    await expect(mobileReview).toBeEnabled();
    await expect.poll(() => mobileReview.evaluate((button) => {
      const { top, bottom } = button.getBoundingClientRect();
      return scrollY === 0 && top >= 0 && bottom <= innerHeight;
    })).toBe(true);
    await range.click();
    await page.setViewportSize({ width: 1360, height: 900 });
    await page.getByRole("button", { name: "Open wallet details" }).click();
    await page.getByRole("button", { name: "Disconnect wallet" }).click();
    await page.getByRole("button", { name: "Close", exact: true }).click();
    const buySide = page.getByRole("radio", { name: "Buy", exact: true });
    const sellSide = page.getByRole("radio", { name: "Sell", exact: true });
    await buySide.press("ArrowRight");
    await expect(sellSide).toBeChecked();
    await sellSide.press("ArrowLeft");
    await expect(buySide).toBeChecked();
    await buySide.press("ArrowRight");
    await expect(sellSide).toBeChecked();
    await page.getByLabel("Quantity", { exact: true }).fill("2");
    await page.getByLabel("Max slippage").fill("0.5%");
    await page.getByRole("tab", { name: "Details", exact: true }).click();
    await expect(page.locator("#trade")).toHaveCount(0);
    await page.getByRole("tab", { name: "Ranges", exact: true }).click();
    await expect(page.getByLabel("Quantity", { exact: true })).toHaveValue("2");
    await expect(page.getByLabel("Max slippage")).toHaveValue("0.5%");
    await page.locator("#trade").getByRole("button", { name: "Connect wallet", exact: true }).click();
    await page.getByRole("button", { name: "Acceptance wallet" }).click();
    await expect(page.getByRole("radio", { name: "Sell", exact: true })).toBeChecked();
    await expect(page.getByLabel("Quantity", { exact: true })).toHaveValue("2");
    await expect(page.getByLabel("Max slippage")).toHaveValue("0.5%");
    await expect(page.getByRole("button", { name: /Above \$90,000 through \$110,000/ })).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("radio", { name: "Buy", exact: true }).check();
    const { q, l, n, b, fee_bps } = await state();
    const quote = quoteTrade(q.slice(0, n), l.slice(0, n), b, fee_bps, 2, 40_000_000n, "buy");
    expect(quote.cash).toBeLessThan(60_000_000n);
    expect(tradeSlippageLimit(quote, 10_000)).toBeGreaterThan(60_000_000n);
    await page.getByLabel("Quantity", { exact: true }).fill("40");
    await page.getByLabel("Max slippage").fill("100%");
    await axe(page);
    const focus = page.getByRole("button", { name: "Review buy", exact: true });
    const inspection = await review(page, "Review buy");
    await expect(inspection).toHaveAccessibleName("Buy");
    await expect(inspection.getByText("Avg. price", { exact: true })).toBeVisible();
    await expect(inspection.getByText("Fee", { exact: true })).toBeVisible();
    await expect(inspection.getByText("Rounding", { exact: true }).locator("..").getByText("Cost up", { exact: true })).toBeVisible();
    await page.setViewportSize({ width: 320, height: 568 });
    await expect.poll(() => inspection.evaluate((node) => {
      const { top, bottom, left, right } = node.getBoundingClientRect();
      return top >= 0 && bottom <= innerHeight && left >= 0 && right <= innerWidth;
    })).toBe(true);
    await page.setViewportSize({ width: 1360, height: 900 });
    await axe(page);
    await page.keyboard.press("Escape");
    await expect(focus).toBeFocused();
    await page.getByLabel("Quantity", { exact: true }).fill("1");
    await page.getByLabel("Max slippage").fill("1%");
  }
  await request(page, "Review buy");
  if (!devnetKey) {
    await page.getByLabel("Max slippage").fill("0");
    const slippage = await review(page, "Review buy");
    const group = decodeSorsAccount("Group", address, (await connection.getAccountInfo(address))!);
    const block = await connection.getLatestBlockhash();
    const movement = buildTransaction(wallet.publicKey, block,
      [protocol.buildBuy(group, wallet.publicKey, 2, 1_000_000n)]);
    movement.sign(wallet);
    const signature = await connection.sendRawTransaction(movement.serialize());
    expect((await connection.confirmTransaction({ ...block, signature }, "confirmed")).value.err).toBeNull();
    await slippage.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(page.getByText("Rejected before submission", { exact: true })).toBeVisible();
    await expect(page.getByText(`${slippageError.name} (${slippageError.code}): ${slippageError.msg}`, { exact: true })).toBeVisible();
    expect((await state()).l[1]).toBe(2_000_000n);
    await page.getByLabel("Max slippage").fill("1%");
  }
  await page.getByRole("radio", { name: "Sell", exact: true }).check();
  await request(page, "Review sell");
  await page.getByRole("tab", { name: "Convert", exact: true }).click();
  await page.getByLabel("Split quantity").fill("2");
  await request(page, "Split");
  await request(page, "Merge");
  await page.getByRole("button", { name: "$90,000 or below", exact: true }).click();
  await request(page, "Initialize wrapper");
  await request(page, /^Initialize escrow: \$90,000 or below$/);
  await request(page, /^Initialize escrow: Above \$90,000 through \$110,000$/);
  await request(page, "Activate wrapper");
  await request(page, "Wrap");
  await request(page, "Unwrap");
  expect((await state()).status).toBe("Open");
  await page.getByRole("tab", { name: "Liquidity", exact: true }).click();
  await expect(page.getByText("Liquidity locked", { exact: true })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Settle", exact: true })).toBeVisible({ timeout: 300_000 });
  await page.getByRole("tab", { name: "Settle", exact: true }).click();
  await request(page, "Freeze market");
  await page.getByLabel("Scenario proof JSON").setInputFiles((await scenario.path())!);
  await request(page, "Resolve market");
  const resolved = await state();
  expect(resolved.status).toBe("Resolved");
  expect(resolved.terminal_price).toBe(100_000_000_000n);
  expect(resolved.winner).toBe(1);
  if (!devnetKey) {
    const picker = await page.context().newPage();
    try {
      for (const [path, tab] of [["/convert", "Convert"], ["/liquidity", "Liquidity"], ["/inspect", "Details"]]) {
        await picker.goto("/#" + path);
        await picker.getByRole("combobox", { name: "Market status" }).click();
        await picker.getByRole("option", { name: "Other", exact: true }).click();
        await expect(picker).toHaveURL(new RegExp(`#${path}\\?status=other$`));
        await picker.locator(`a[href="#${path}?market=${address.toBase58()}"]`).click();
        await expect(picker.getByRole("tab", { name: tab, exact: true })).toHaveAttribute("aria-selected", "true");
      }
    } finally {
      await picker.close();
    }
  }
  await clearReceipts(page);
  await menu(page, "Portfolio");
  const marketLink = page.locator(`a[href="#/markets/${address.toBase58()}"]`);
  const marketCard = page.getByRole("region").filter({ has: marketLink });
  await expect(marketCard).toHaveCount(1);
  await expect(marketCard.getByRole("link")).toHaveCount(1);
  await expect(marketCard.getByText(/^Redeemable:/)).toBeVisible();
  if (!devnetKey) await axe(page);
  const screenshots = process.env.SORS_BROWSER_RESOLVED_SCREENSHOTS;
  async function captureResolved(screen: string) {
    if (!screenshots) return;
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await page.setViewportSize({ width, height });
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: join(screenshots, `${width}-resolved-${screen}.png`), animations: "disabled" });
    }
    await page.setViewportSize({ width: 1360, height: 900 });
  }
  await captureResolved("portfolio");
  await marketCard.locator(marketLink).click();
  await page.getByRole("tab", { name: "Settle", exact: true }).click();
  if (screenshots) await expect(page.getByRole("button", { name: "Redeem winnings", exact: true })).toBeEnabled();
  await captureResolved("redeem");
  await request(page, "Redeem winnings");
  await dismissReceipt(page);
  await menu(page, "Portfolio");
  await marketCard.locator(marketLink).click();
  await page.getByRole("tab", { name: "Liquidity", exact: true }).click();
  await expect(page.getByText("Estimated residual", { exact: true })).toBeVisible();
  await page.getByLabel("Shares", { exact: true }).fill("40");
  const minimum = page.getByLabel("Minimum tUSDC", { exact: true });
  await expect(minimum).toHaveValue("0.000001");
  if (!devnetKey) {
    await minimum.fill("0");
    const withdrawal = await review(page, "Withdraw residual");
    const acknowledgement = withdrawal.getByRole("checkbox", { name: "I understand my shares may burn without a payout." });
    const confirm = withdrawal.getByRole("button", { name: "Confirm", exact: true });
    await expect(confirm).toBeDisabled();
    await acknowledgement.check();
    await expect(confirm).toBeEnabled();
    await withdrawal.getByRole("button", { name: "Back", exact: true }).click();
    await review(page, "Withdraw residual");
    await expect(acknowledgement).not.toBeChecked();
    await expect(confirm).toBeDisabled();
    await acknowledgement.check();
    await confirm.click();
    await expect(page.getByText("Confirmed", { exact: true })).toBeVisible();
  } else await request(page, "Withdraw residual");
  await expect(page.getByRole("button", { name: "Withdraw residual", exact: true })).toHaveCount(0);
  expect((await connection.getTokenSupply(protocol.addresses.lpMint(address).address)).value.amount).toBe("0");
  expect(errors).toEqual([]);
});

test("wallet rejection is explicit and a reconnect cannot reuse the same wallet's pending approval", async ({ page }) => {
  test.skip(Boolean(devnetKey), "Local-only wallet fault injection");
  const { connection } = await cluster();
  const wallet = Keypair.generate();
  const errors = collectErrors(page);
  const adapter = await installWallet(page, wallet, network);
  await page.goto("/");
  await connectWallet(page);
  const block = await connection.getLatestBlockhash();
  const funded = await connection.requestAirdrop(wallet.publicKey, LAMPORTS_PER_SOL);
  expect((await connection.confirmTransaction({ ...block, signature: funded }, "confirmed")).value.err).toBeNull();

  const release = adapter.hold();
  await menu(page, "Get tUSDC");
  const pending = await review(page, "Review request");
  await pending.getByRole("button", { name: "Confirm", exact: true }).click();
  await expect(page.getByText("Awaiting wallet", { exact: true })).toBeVisible();
  await expect.poll(adapter.requests).toBe(1);
  await page.getByRole("button", { name: "Open wallet details" }).click();
  await page.getByRole("button", { name: "Disconnect wallet" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Acceptance wallet" }).click();
  release();
  await expect(page.getByText("Wallet changed. Transaction was not submitted.", { exact: true })).toBeVisible();
  expect(await connection.getSignaturesForAddress(wallet.publicKey)).toHaveLength(1);

  adapter.reject();
  await menu(page, "Get tUSDC");
  const rejected = await review(page, "Review request");
  await rejected.getByRole("button", { name: "Confirm", exact: true }).click();
  await expect(page.getByText("Wallet rejected", { exact: true })).toBeVisible();
  await expect(page.getByText("User rejected the transaction.", { exact: true })).toBeVisible();
  expect(await connection.getSignaturesForAddress(wallet.publicKey)).toHaveLength(1);
  expect(errors).toEqual([]);
});

test("wallet approval returned while the page is hidden is verified and submitted once", async ({ page }) => {
  test.skip(Boolean(devnetKey), "Local-only visibility fault injection");
  const { connection } = await cluster();
  const wallet = Keypair.generate();
  const block = await connection.getLatestBlockhash();
  const funded = await connection.requestAirdrop(wallet.publicKey, LAMPORTS_PER_SOL);
  expect((await connection.confirmTransaction({ ...block, signature: funded }, "confirmed")).value.err).toBeNull();
  const adapter = await installWallet(page, wallet, network);
  const errors = collectErrors(page);
  const methods: string[] = [];
  await page.route(new URL(rpcUrl!).origin + "/**", async (route) => {
    methods.push(route.request().postDataJSON().method);
    await route.continue();
  });
  await page.goto("/");
  await connectWallet(page);
  await menu(page, "Get tUSDC");
  if (!await connection.getAccountInfo(protocol.addresses.config().address)) {
    await request(page, "Initialize deployment");
    await menu(page, "Get tUSDC");
  }
  const approvals = adapter.requests();
  const release = adapter.hold();
  const dialog = await review(page, "Review request");
  await dialog.getByRole("button", { name: "Confirm", exact: true }).click();
  await expect.poll(adapter.requests).toBe(approvals + 1);
  await page.evaluate(() => Object.defineProperty(document, "hidden", { configurable: true, value: true }));
  methods.length = 0;
  release();
  await expect(page.getByText("Confirmed", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.hidden)).toBe(true);
  expect(methods).toContain("getGenesisHash");
  expect(methods.indexOf("sendTransaction")).toBeGreaterThan(methods.indexOf("getGenesisHash"));
  expect(methods.filter((method) => method === "sendTransaction")).toHaveLength(1);
  expect(adapter.requests()).toBe(approvals + 1);
  expect(errors).toEqual([]);
});

for (const fallback of [false, true]) {
  test(`two tabs cannot submit for the same wallet (${fallback ? "storage fallback" : "Web Locks"})`, async ({ context, page }) => {
    test.skip(Boolean(devnetKey), "Local-only cross-tab submission check");
    if (fallback) await context.addInitScript(() => Object.defineProperty(navigator, "locks", { value: undefined }));
    const { connection } = await cluster();
    const wallet = Keypair.generate();
    const block = await connection.getLatestBlockhash();
    const funded = await connection.requestAirdrop(wallet.publicKey, LAMPORTS_PER_SOL);
    expect((await connection.confirmTransaction({ ...block, signature: funded }, "confirmed")).value.err).toBeNull();
    const second = await context.newPage();
    const firstAdapter = await installWallet(page, wallet, network);
    const secondAdapter = await installWallet(second, wallet, network);
    await page.goto("/");
    await connectWallet(page);
    await menu(page, "Get tUSDC");
    if (!await connection.getAccountInfo(protocol.addresses.config().address)) {
      await request(page, "Initialize deployment");
      await menu(page, "Get tUSDC");
    }
    const approvals = firstAdapter.requests();
    const release = firstAdapter.hold();
    try {
      const first = await review(page, "Review request");
      await first.getByRole("button", { name: "Confirm", exact: true }).click();
      await expect.poll(firstAdapter.requests).toBe(approvals + 1);
      await second.goto("/");
      await connectWallet(second);
      await menu(second, "Get tUSDC");
      const next = await review(second, "Review request");
      await next.getByRole("button", { name: "Confirm", exact: true }).click();
      await expect(second.getByText("Another tab is submitting for this wallet.", { exact: true })).toBeVisible();
      expect(secondAdapter.requests()).toBe(0);
    } finally {
      release();
      await second.close();
    }
    await expect(page.getByText("Confirmed", { exact: true })).toBeVisible();
  });
}

test("preview serves anti-framing response headers", async ({ request }) => {
  const response = await request.get("/");
  expect(response.ok()).toBe(true);
  expect(response.headers()["content-security-policy"]).toBe("frame-ancestors 'none'");
  expect(response.headers()["x-frame-options"]).toBe("DENY");
});

test("app refuses to start in a frame when the host cannot set anti-framing headers", async ({ page }) => {
  const requests: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST") requests.push(request.url());
  });
  await page.route("**/frame-test", (route) => route.fulfill({
    contentType: "text/html",
    body: '<iframe title="Embedded Sors" src="/"></iframe>',
  }));
  await page.route("**/", async (route) => {
    const response = await route.fetch();
    const headers = response.headers();
    delete headers["content-security-policy"];
    delete headers["x-frame-options"];
    await route.fulfill({ response, headers });
  });
  const refusal = page.waitForEvent("pageerror", (error) => error.message === "Sors cannot run inside a frame.");
  await page.goto("/frame-test");
  await refusal;
  const framed = page.frameLocator("iframe");
  await expect(framed.locator("#root")).toBeEmpty();
  expect(requests).toEqual([]);
});

test("discovery fetches listings in parallel but never renders cards from an unverified network", async ({ page }) => {
  test.skip(Boolean(devnetKey), "Local-only RPC fault injection");
  const errors = collectErrors(page);
  const adapter = await installWallet(page, Keypair.generate(), network);
  const methods: string[] = [];
  let finishGenesis!: () => void;
  const genesis = new Promise<void>((resolve) => { finishGenesis = resolve; });
  const address = Keypair.generate().publicKey.toBase58();
  const data = Buffer.alloc(203);
  Buffer.from([209, 249, 208, 63, 182, 89, 186, 254, 1, 0, 1, 3]).copy(data);
  data[26] = 3;
  data.write("BTC", 27);
  data.writeBigInt64LE(BigInt(Math.floor(Date.now() / 1000) + 3600), 79);
  data.writeBigUInt64LE(100n, 87);
  data.writeBigUInt64LE(200n, 95);
  await page.route(new URL(rpcUrl!).origin + "/**", async (route) => {
    const request = route.request().postDataJSON();
    methods.push(request.method);
    if (request.method === "getGenesisHash") await genesis;
    const listing = { pubkey: address, account: { owner: request.params?.[0], executable: false, data: [data.toString("base64"), "base64"] } };
    await route.fulfill({ json: { jsonrpc: "2.0", id: request.id,
      result: request.method === "getGenesisHash" ? SystemProgram.programId.toBase58()
        : request.method === "getProgramAccounts" ? [listing] : { value: null } } });
  });
  await page.addInitScript(() => {
    const observer = new MutationObserver((records) => {
      for (const record of records) for (const node of record.addedNodes) {
        if (node instanceof Element && (node.matches(".market-link") || node.querySelector(".market-link"))) {
          document.documentElement.dataset.marketRendered = "true";
        }
      }
    });
    observer.observe(document, { childList: true, subtree: true });
  });
  const listingResponse = page.waitForResponse((response) => response.request().method() === "POST" &&
    response.request().postDataJSON().method === "getProgramAccounts");
  const clockResponse = page.waitForResponse((response) => response.request().method() === "POST" &&
    response.request().postDataJSON().method === "getAccountInfo");
  await page.goto("/");
  try {
    await Promise.all([listingResponse, clockResponse]);
    await expect(page.getByRole("status", { name: "Loading…" })).toBeVisible();
    await expect(page.locator(".market-link")).toHaveCount(0);
  }
  finally { finishGenesis(); }
  await expect(page.getByText("RPC genesis hash does not match the configured Sors network")).toBeVisible();
  await expect(page.locator("html")).not.toHaveAttribute("data-market-rendered", "true");
  await connectWallet(page);
  await menu(page, "Get tUSDC");
  await expect(page.getByRole("button", { name: "Review request" })).toBeDisabled();
  expect(adapter.requests()).toBe(0);
  expect(methods).toContain("getGenesisHash");
  expect(methods.every((method) => ["getGenesisHash", "getProgramAccounts", "getAccountInfo"].includes(method))).toBe(true);
  expect(errors).toEqual([]);
});

test("320px review fits, traps focus and restores it, with no axe or console errors", async ({ page }) => {
  test.skip(Boolean(devnetKey), "The Localnet lifecycle creates the accessibility fixture");
  const { connection } = await cluster();
  const wallet = Keypair.generate();
  const block = await connection.getLatestBlockhash();
  const signature = await connection.requestAirdrop(wallet.publicKey, LAMPORTS_PER_SOL);
  expect((await connection.confirmTransaction({ ...block, signature }, "confirmed")).value.err).toBeNull();
  const errors = collectErrors(page);
  await page.setViewportSize({ width: 320, height: 568 });
  await installWallet(page, wallet, network);
  await page.goto("/");
  await connectWallet(page);
  await menu(page, "Get tUSDC");
  const dialog = await review(page, "Review request");
  const confirm = dialog.getByRole("button", { name: "Confirm", exact: true });
  await expect(confirm).toBeInViewport();
  for (let tab = 0; tab < 4; tab++) {
    await page.keyboard.press("Tab");
    expect(await dialog.evaluate((node) => node.contains(document.activeElement))).toBe(true);
  }
  await axe(page);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Navigation", exact: true })).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  expect(errors).toEqual([]);
});

test("lost send response is recoverable and blocks another tab from signing", async ({ page, context }) => {
  test.skip(Boolean(devnetKey), "Local-only RPC fault injection");
  const { connection } = await cluster();
  const wallet = Keypair.generate();
  const block = await connection.getLatestBlockhash();
  const funding = await connection.requestAirdrop(wallet.publicKey, LAMPORTS_PER_SOL);
  expect((await connection.confirmTransaction({ ...block, signature: funding }, "confirmed")).value.err).toBeNull();
  const errors = collectErrors(page);
  await installWallet(page, wallet, network);
  let sent = 0;
  let statusChecks = 0;
  await page.route(new URL(rpcUrl!).origin + "/**", async (route) => {
    const request = route.request().postDataJSON();
    if (request.method === "getSignatureStatuses" && statusChecks++ === 0) {
      return route.fulfill({ json: { jsonrpc: "2.0", id: request.id, error: { code: -32603, message: "Unavailable" } } });
    }
    if (request.method !== "sendTransaction") return route.continue();
    sent++;
    const response = await route.fetch();
    expect((await response.json()).result).toBeTruthy();
    await route.fulfill({ json: { jsonrpc: "2.0", id: request.id, result: null } });
  });
  await page.goto("/");
  await connectWallet(page);
  await menu(page, "Get tUSDC");
  const dialog = await review(page, "Review request");
  await dialog.getByRole("button", { name: "Confirm", exact: true }).click();
  await expect(page.getByText("Unconfirmed — submission status unknown", { exact: true })).toBeVisible();
  await expect(page.getByText(/^Transaction signature: /)).toBeVisible();
  await expect(page.getByText("Confirmed", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Check status" })).toBeVisible();
  const second = await context.newPage();
  const otherErrors = collectErrors(second);
  try {
    const adapter = await installWallet(second, wallet, network);
    let secondChecks = 0;
    let secondSends = 0;
    let obscureStatus = true;
    const checked: string[][] = [];
    await second.route(new URL(rpcUrl!).origin + "/**", async (route) => {
      const request = route.request().postDataJSON();
      if (request.method === "getSignatureStatuses") {
        secondChecks++;
        checked.push(request.params[0]);
        if (obscureStatus) {
          return route.fulfill({ json: { jsonrpc: "2.0", id: request.id, error: { code: -32603, message: "Unavailable" } } });
        }
      }
      if (request.method === "sendTransaction") secondSends++;
      return route.continue();
    });
    await second.goto("/");
    await connectWallet(second);
    await menu(second, "Get tUSDC");
    const reviewDialog = await review(second, "Review request");
    await reviewDialog.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(second.getByRole("heading", { name: "Pending: Get tUSDC", exact: true })).toBeVisible();
    await expect(second.getByText("Error", { exact: true })).toHaveCount(0);
    await expect(second.getByText("Confirmed", { exact: true })).toHaveCount(0);
    await expect(second.getByText(/^Transaction signature: /)).toHaveCount(0);
    expect(secondChecks).toBe(0);
    expect(adapter.requests()).toBe(0);
    await axe(second);
    await second.getByRole("button", { name: "Check status" }).click();
    await expect.poll(() => secondChecks).toBeGreaterThan(0);
    await expect(second.getByRole("button", { name: "Check status" })).toBeVisible();
    await expect(second.getByText(/^Transaction signature: /)).toHaveText(await page.getByText(/^Transaction signature: /).innerText());

    await page.getByRole("button", { name: "Check status" }).click();
    await expect(page.getByText("Confirmed", { exact: true })).toBeVisible();
    obscureStatus = false;
    await second.getByRole("button", { name: "Check status" }).click();
    await expect(second.getByText("Confirmed", { exact: true })).toBeVisible();
    const signatureText = await page.getByText(/^Transaction signature: /).innerText();
    await expect(second.getByText(/^Transaction signature: /)).toHaveText(signatureText);
    const signature = signatureText.replace("Transaction signature: ", "");
    expect(checked).toEqual([[signature], [signature]]);
    expect(adapter.requests()).toBe(0);
    expect(secondSends).toBe(0);
    expect(otherErrors).toEqual([]);
  } finally {
    await second.close();
  }
  await expect(page.getByText("Confirmed", { exact: true })).toBeVisible();
  expect(sent).toBe(1);
  expect(statusChecks).toBeGreaterThan(1);
  expect(errors).toEqual([]);
});

test("an open receipt checks its own signature after another tab submits", async ({ page, context }) => {
  test.skip(Boolean(devnetKey), "Local-only RPC fault injection");
  const { connection } = await cluster();
  const wallet = Keypair.generate();
  const block = await connection.getLatestBlockhash();
  const funding = await connection.requestAirdrop(wallet.publicKey, LAMPORTS_PER_SOL);
  expect((await connection.confirmTransaction({ ...block, signature: funding }, "confirmed")).value.err).toBeNull();
  const errors = collectErrors(page);
  const adapter = await installWallet(page, wallet, network);
  const checked: string[][] = [];
  let original: string;
  await page.route(new URL(rpcUrl!).origin + "/**", async (route) => {
    const request = route.request().postDataJSON();
    if (request.method === "sendTransaction") {
      const response = await route.fetch();
      original = (await response.json()).result;
      expect(original).toBeTruthy();
      return route.fulfill({ json: { jsonrpc: "2.0", id: request.id, result: null } });
    }
    if (request.method === "getSignatureStatuses") {
      checked.push(request.params[0]);
      if (checked.length === 1) {
        return route.fulfill({ json: { jsonrpc: "2.0", id: request.id, error: { code: -32603, message: "Unavailable" } } });
      }
    }
    return route.continue();
  });
  await page.goto("/");
  await connectWallet(page);
  await menu(page, "Get tUSDC");
  const dialog = await review(page, "Review request");
  await dialog.getByRole("button", { name: "Confirm", exact: true }).click();
  await expect(page.getByText("Unconfirmed — submission status unknown", { exact: true })).toBeVisible();
  await expect(page.getByText(/^Transaction signature: /)).toHaveText(`Transaction signature: ${original!}`);

  const second = await context.newPage();
  const otherErrors = collectErrors(second);
  try {
    const otherAdapter = await installWallet(second, wallet, network);
    let replacement: string | undefined;
    let obscureReplacement = true;
    await second.route(new URL(rpcUrl!).origin + "/**", async (route) => {
      const request = route.request().postDataJSON();
      if (request.method === "sendTransaction") {
        const response = await route.fetch();
        replacement = (await response.json()).result;
        expect(replacement).toBeTruthy();
        return route.fulfill({ json: { jsonrpc: "2.0", id: request.id, result: null } });
      }
      if (request.method === "getSignatureStatuses" && obscureReplacement && request.params[0][0] === replacement) {
        return route.fulfill({ json: { jsonrpc: "2.0", id: request.id, error: { code: -32603, message: "Unavailable" } } });
      }
      return route.continue();
    });
    await second.goto("/");
    await connectWallet(second);
    await second.getByRole("button", { name: "Check status" }).click();
    await expect(second.getByText("Confirmed", { exact: true })).toBeVisible();
    await expect(second.getByText(/^Transaction signature: /)).toHaveText(`Transaction signature: ${original!}`);
    await menu(second, "Get tUSDC");
    await second.getByLabel("tUSDC quantity (up to 1,000)").fill("11");
    const replacementDialog = await review(second, "Review request");
    await replacementDialog.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(second.getByText("Unconfirmed — submission status unknown", { exact: true })).toBeVisible();
    expect(replacement).not.toBe(original!);
    await expect(second.getByText(/^Transaction signature: /)).toHaveText(`Transaction signature: ${replacement}`);
    expect(otherAdapter.requests()).toBe(1);

    await page.getByRole("button", { name: "Check status" }).click();
    await expect(page.getByText("Confirmed", { exact: true })).toBeVisible();
    await expect(page.getByText(/^Transaction signature: /)).toHaveText(`Transaction signature: ${original!}`);
    expect(checked).toEqual([[original!], [original!]]);
    expect(adapter.requests()).toBe(1);

    obscureReplacement = false;
    await second.getByRole("button", { name: "Check status" }).click();
    await expect(second.getByText("Confirmed", { exact: true })).toBeVisible();
    await expect(second.getByText(/^Transaction signature: /)).toHaveText(`Transaction signature: ${replacement}`);
    expect(otherErrors).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await second.close();
  }
});

test("a corrupt pending record blocks signing until acknowledged", async ({ page }) => {
  test.skip(Boolean(devnetKey), "Local-only storage fault injection");
  const { connection } = await cluster();
  const wallet = Keypair.generate();
  const block = await connection.getLatestBlockhash();
  const funding = await connection.requestAirdrop(wallet.publicKey, LAMPORTS_PER_SOL);
  expect((await connection.confirmTransaction({ ...block, signature: funding }, "confirmed")).value.err).toBeNull();
  const errors = collectErrors(page);
  const adapter = await installWallet(page, wallet, network);
  await page.goto("/");
  const key = `sors:pending:localnet:${process.env.VITE_LOCALNET_GENESIS_HASH}:${wallet.publicKey.toBase58()}`;
  await page.evaluate((key) => localStorage.setItem(key, "corrupt"), key);
  await connectWallet(page);
  const invalid = page.getByText("Invalid recovery record", { exact: true });
  await expect(invalid).toBeVisible();

  await menu(page, "Get tUSDC");
  const dialog = await review(page, "Review request");
  await dialog.getByRole("button", { name: "Confirm", exact: true }).click();
  await expect(invalid).toBeVisible();
  expect(adapter.requests()).toBe(0);
  expect(await page.evaluate((key) => localStorage.getItem(key), key)).toBe("corrupt");

  await page.getByRole("button", { name: "Acknowledge", exact: true }).click();
  await expect(invalid).toHaveCount(0);
  expect(await page.evaluate((key) => localStorage.getItem(key), key)).toBeNull();
  await menu(page, "Get tUSDC");
  await request(page, "Review request");
  expect(adapter.requests()).toBe(1);
  expect(errors).toEqual([]);
});
