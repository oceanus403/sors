import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { getWallets } from "@wallet-standard/app";
import type { WalletAccount } from "@wallet-standard/base";
import type { Network } from "../../network";
import { signWithWallet, signingAccount, supported, type SolanaWallet } from "../wallet-adapter";

const registry = getWallets();

export function useSolanaWallet(network: Network) {
  const chain = `solana:${network}` as const;
  const [wallets, setWallets] = useState(() => registry.get().filter(supported));
  const [wallet, setWallet] = useState<SolanaWallet | null>(null);
  const [accounts, setAccounts] = useState<readonly WalletAccount[]>([]);
  const [error, setError] = useState("");
  const [connecting, setConnecting] = useState(false);
  const account = signingAccount(accounts, chain);
  const current = useRef({ wallet, accounts, chain, generation: 0 });
  const connectRequest = useRef(0);
  const sessionGeneration = useCallback(() => current.current.generation, []);

  const updateSession = useCallback((nextWallet: SolanaWallet | null, nextAccounts: readonly WalletAccount[]) => {
    const live = current.current;
    if (live.wallet !== nextWallet ||
        signingAccount(live.accounts, live.chain)?.address !== signingAccount(nextAccounts, live.chain)?.address) {
      live.generation++;
    }
    live.wallet = nextWallet;
    live.accounts = nextAccounts;
    setWallet(nextWallet);
    setAccounts(nextAccounts);
  }, []);

  useLayoutEffect(() => {
    const live = current.current;
    if (live.chain !== chain) {
      live.chain = chain;
      live.generation++;
    }
  }, [chain]);

  useLayoutEffect(() => {
    const change = () => setWallets(registry.get().filter(supported));
    const stopRegister = registry.on("register", change);
    const stopUnregister = registry.on("unregister", (...removed) => {
      const selected = current.current.wallet;
      if (selected && removed.includes(selected)) updateSession(null, []);
      change();
    });
    change();
    return () => {
      current.current.generation++;
      connectRequest.current++;
      stopRegister();
      stopUnregister();
    };
  }, [updateSession]);

  useLayoutEffect(() => {
    if (!wallet) return;
    let active = true;
    const stop = wallet.features["standard:events"].on("change", ({ accounts: next }) => {
      if (!active || !next || current.current.wallet !== wallet) return;
      if (signingAccount(next, current.current.chain)) updateSession(wallet, next);
      else updateSession(null, []);
    });
    return () => { active = false; stop(); };
  }, [updateSession, wallet]);

  async function connect(selected: SolanaWallet) {
    if (!supported(selected)) return false;
    const request = ++connectRequest.current;
    const generation = sessionGeneration();
    setConnecting(true);
    setError("");
    try {
      const result = await selected.features["standard:connect"].connect();
      if (request !== connectRequest.current || generation !== sessionGeneration() || !registry.get().includes(selected) ||
          !supported(selected)) return false;
      if (!signingAccount(result.accounts, current.current.chain)) {
        setError(`Wallet does not support ${network}.`);
        return false;
      }
      updateSession(selected, result.accounts);
      return true;
    } catch {
      if (request === connectRequest.current && generation === sessionGeneration()) setError("Wallet connection failed.");
      return false;
    } finally {
      if (request === connectRequest.current) setConnecting(false);
    }
  }

  async function disconnect() {
    const request = ++connectRequest.current;
    const selected = current.current.wallet;
    setError("");
    setConnecting(false);
    updateSession(null, []);
    try {
      await selected?.features["standard:disconnect"]?.disconnect();
    } catch {
      if (request === connectRequest.current) setError("Wallet disconnect failed.");
    }
  }

  const sign = useCallback((transaction: Uint8Array) =>
    signWithWallet(wallet, account, chain, transaction), [account, chain, wallet]);
  return { wallet, address: account?.address ?? null, wallets, connecting, connect, disconnect, error, sign, sessionGeneration };
}
