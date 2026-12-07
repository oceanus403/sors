import bs58 from "bs58";
import { clusterFor, localBrowserTests, type Cluster, type Network } from "../network";
import { decodeListing, discoveryProgram, listingParams, type Listing } from "./discovery-account.ts";
import { createReadTransport } from "./read-transport.ts";

const devnetGenesis = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const clockAccount = "SysvarC1ock11111111111111111111111111111111";
const sysvarOwner = "Sysvar1111111111111111111111111111111111111";

const initialNetwork = localBrowserTests ? "localnet" : "devnet";
let initialDiscovery: ReturnType<typeof createDiscovery> | undefined;

export function discoveryFor(network: Network) {
  return network === initialNetwork
    ? initialDiscovery ??= createDiscovery(clusterFor(network))
    : createDiscovery(clusterFor(network));
}

export function startInitialListing() {
  discoveryFor(initialNetwork).preload();
}

function createDiscovery(cluster: Cluster) {
  const endpoint = new URL(cluster.endpoint).href;
  const program = cluster.program || discoveryProgram;
  const transport = createReadTransport({ spacing: endpoint === "https://api.devnet.solana.com/" ? 280 : 0, initialBurst: 3 });
  async function rpc<T>(method: string, params: unknown[] = []): Promise<T> {
    const id = crypto.randomUUID();
    const response = await transport(endpoint, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    if (!response.ok) throw new Error("Unable to read market data.");
    const message = await response.json();
    if (message.id !== id || message.jsonrpc !== "2.0" || message.error || !("result" in message)) throw new Error("Invalid market RPC response.");
    return message.result as T;
  }
  async function list(): Promise<Listing[]> {
    const accounts = await rpc<{ pubkey: string; account: { owner: string; executable: boolean; data: [string, string] } }[]>(
      "getProgramAccounts", listingParams(program),
    );
    return accounts.map(({ pubkey, account }) => {
      if (account.owner !== program || account.executable !== false || account.data[1] !== "base64" || bs58.decode(pubkey).length !== 32) {
        throw new Error("Invalid market listing account.");
      }
      return { address: pubkey, ...decodeListing(Uint8Array.from(atob(account.data[0]), (char) => char.charCodeAt(0))) };
    });
  }
  let started = false;
  let firstListing: Promise<Listing[]> | undefined;
  let firstVerification: Promise<string> | undefined;
  let firstClock: Promise<bigint> | undefined;
  async function verify() {
    const expected = cluster.name === "devnet" ? devnetGenesis : cluster.expectedGenesisHash;
    if (!expected.trim()) return "The expected Localnet genesis hash is unavailable.";
    return await rpc<string>("getGenesisHash") === expected ? "" : "RPC genesis hash does not match the configured Sors network";
  }
  async function clock() {
    const { value } = await rpc<{ value: { owner: string; executable: boolean; data: [string, string] } | null }>(
      "getAccountInfo", [clockAccount, { commitment: "confirmed", encoding: "base64", dataSlice: { offset: 32, length: 8 } }],
    );
    if (!value || value.owner !== sysvarOwner || value.executable !== false || value.data[1] !== "base64") {
      throw new Error("Cluster clock is unavailable.");
    }
    const bytes = Uint8Array.from(atob(value.data[0]), (char) => char.charCodeAt(0));
    if (bytes.length !== 8) throw new Error("Invalid cluster clock.");
    return new DataView(bytes.buffer).getBigInt64(0, true);
  }
  return {
    clock() {
      const pending = firstClock;
      firstClock = undefined;
      return pending ?? clock();
    },
    verify() {
      const pending = firstVerification;
      firstVerification = undefined;
      return pending ?? verify();
    },
    preload() {
      if (started || document.hidden) return;
      started = true;
      firstListing = list();
      firstVerification = verify();
      firstClock = clock();
      void firstListing.catch(() => {});
      void firstVerification.catch(() => {});
      void firstClock.catch(() => {});
    },
    list() {
      started = true;
      const pending = firstListing;
      firstListing = undefined;
      return pending ?? list();
    },
  };
}
