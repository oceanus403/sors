export type Network = "localnet" | "devnet";
export type Cluster = { endpoint: string; program?: string } & (
  | { name: "localnet"; expectedGenesisHash: string }
  | { name: "devnet" }
);
export const localBrowserTests = import.meta.env.VITE_TEST_LOCALNET === "1";

export function clusterFor(name: Network): Cluster {
  if (!localBrowserTests || name === "devnet") {
    return {
      name: "devnet",
      endpoint: import.meta.env.VITE_DEVNET_RPC || "https://api.devnet.solana.com",
      program: import.meta.env.VITE_DEVNET_PROGRAM_ID,
    };
  }
  return {
    name,
    endpoint: import.meta.env.VITE_LOCALNET_RPC || "http://127.0.0.1:8899",
    expectedGenesisHash: import.meta.env.VITE_LOCALNET_GENESIS_HASH || "",
  };
}
