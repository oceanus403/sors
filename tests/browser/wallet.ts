import { expect, type Page } from "@playwright/test";
import { Keypair, VersionedTransaction } from "@solana/web3.js";

export async function installWallet(page: Page, wallet: Keypair, network: "localnet" | "devnet", icon = "https://wallet-icon.invalid/untrusted.png") {
  let requests = 0;
  let reject = false;
  let approval: Promise<void> | undefined;
  await page.exposeFunction("signTestTransaction", async (data: number[], chain: string) => {
    requests++;
    expect(chain).toBe("solana:" + network);
    await approval;
    if (reject) throw new Error("User rejected the transaction.");
    const transaction = VersionedTransaction.deserialize(Uint8Array.from(data));
    transaction.sign([wallet]);
    return [...transaction.serialize()];
  });
  await page.addInitScript(({ address, bytes, chain, icon }) => {
    const account = { address, publicKey: Uint8Array.from(bytes), chains: [chain], features: ["solana:signTransaction"] };
    const listeners = new Set<(change: { accounts: typeof account[] }) => void>();
    let accounts: typeof account[] = [];
    const testWallet = {
      version: "1.0.0", name: "Acceptance wallet", icon, chains: account.chains,
      get accounts() { return accounts; },
      features: {
        "standard:connect": { version: "1.0.0", connect: async () => ({ accounts: accounts = [account] }) },
        "standard:disconnect": { version: "1.0.0", disconnect: async () => {
          accounts = [];
          listeners.forEach((listener) => listener({ accounts }));
        } },
        "standard:events": { version: "1.0.0", on: (_event: string, listener: (change: { accounts: typeof account[] }) => void) => {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        } },
        "solana:signTransaction": {
          version: "1.0.0", supportedTransactionVersions: ["legacy", 0],
          signTransaction: async ({ transaction, chain }: { transaction: Uint8Array; chain: string }) => {
            const bridge = Reflect.get(window, "signTestTransaction") as (data: number[], chain: string) => Promise<number[]>;
            try { return [{ signedTransaction: Uint8Array.from(await bridge([...transaction], chain)) }]; }
            catch { throw new Error("User rejected the transaction."); }
          },
        },
      },
    };
    window.addEventListener("wallet-standard:app-ready", (event) => {
      (event as CustomEvent<{ register: (wallet: typeof testWallet) => void }>).detail.register(testWallet);
    });
  }, { address: wallet.publicKey.toBase58(), bytes: [...wallet.publicKey.toBytes()], chain: "solana:" + network, icon });
  return {
    requests: () => requests,
    reject: () => { reject = true; },
    hold: () => {
      let release!: () => void;
      approval = new Promise<void>((resolve) => { release = resolve; });
      return release;
    },
  };
}

export async function connectWallet(page: Page) {
  const trigger = page.getByRole("button", { name: "Connect wallet", exact: true }).first();
  await trigger.click();
  await page.getByRole("button", { name: "Acceptance wallet" }).click();
  await expect(page.getByRole("button", { name: "Open wallet details" })).toBeFocused();
}
