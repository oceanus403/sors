import { Connection, PublicKey, SolanaJSONRPCError, Transaction } from "@solana/web3.js";
import type { Commitment, TransactionInstruction } from "@solana/web3.js";
import { SORS_PROGRAM_ID } from "./bindings.ts";

export const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const PUBLIC_GENESIS_HASHES = new Set([
  DEVNET_GENESIS_HASH,
  "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
  "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY",
]);

type NetworkIdentity =
  | { readonly network: "localnet"; readonly expectedGenesisHash: string }
  | { readonly network: "devnet" };

export type NetworkConfig = NetworkIdentity & {
  readonly rpcUrl?: string;
  readonly programId?: PublicKey;
  readonly commitment?: Commitment;
};

function expectedGenesis(config: NetworkIdentity): string {
  if (config.network === "devnet") return DEVNET_GENESIS_HASH;
  if (config.network !== "localnet") throw new Error("Unsupported Sors network");
  const hash = config.expectedGenesisHash;
  if (typeof hash !== "string" || !hash.trim() || PUBLIC_GENESIS_HASHES.has(hash)) {
    throw new Error("Localnet requires an expected local genesis hash");
  }
  return hash;
}

function parseRpcUrl(input: string): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error("Invalid Sors RPC URL");
  }
  if (url.username || url.password) throw new Error("Sors RPC URLs must not include userinfo");
  return url;
}

function redactRpcUrls(message: string): string {
  return message.replace(/\b(?:https?|wss?):\/\/[^\s"'<>\x60]+/gi, value => {
    try {
      const url = new URL(value);
      return `${url.origin}/${url.pathname !== "/" || url.search || url.hash ? "<redacted>" : ""}`;
    } catch {
      return "[redacted RPC URL]";
    }
  });
}

class SendRpcError extends SolanaJSONRPCError {}

async function fetchRpc(input: RequestInfo | URL, init?: RequestInit, transport: typeof fetch = globalThis.fetch): Promise<Response> {
  try {
    const response = await transport(input, init);
    const text = await response.text();
    const statusText = redactRpcUrls(response.statusText);
    if (!response.ok) {
      const body = [204, 205, 304].includes(response.status) ? null : redactRpcUrls(text);
      return new Response(body, { status: response.status, statusText });
    }
    if ([204, 205].includes(response.status)) return new Response(null, { status: response.status, statusText });
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error("Invalid Sors RPC response");
    }
    const messages = Array.isArray(payload) ? payload : [payload];
    let hasErrors = false;
    for (const message of messages) {
      if (message && typeof message === "object" && "error" in message && message.error !== undefined) {
        hasErrors = true;
        message.error = JSON.parse(JSON.stringify(message.error, (_key, value: unknown) =>
          typeof value === "string" ? redactRpcUrls(value) : value));
      }
    }
    if (hasErrors && !Array.isArray(payload) && typeof init?.body === "string") {
      const request = JSON.parse(init.body);
      const reply = payload as { jsonrpc?: unknown; id?: unknown; error?: { code?: unknown; message?: unknown; data?: unknown } };
      const rpcError = reply.error;
      if (request.method === "sendTransaction" && reply.jsonrpc === "2.0" && reply.id === request.id &&
        !("result" in reply) && typeof rpcError?.code === "number" && Number.isInteger(rpcError.code) &&
        typeof rpcError.message === "string") {
        // web3.js 1.x discards the numeric code when it constructs SendTransactionError.
        throw new SendRpcError({ code: rpcError.code, message: rpcError.message, data: rpcError.data });
      }
    }
    return new Response(hasErrors ? JSON.stringify(payload) : text, { status: response.status, statusText });
  } catch (error) {
    if (error instanceof SendRpcError) throw error;
    throw new Error(error instanceof Error ? redactRpcUrls(error.message) : "Sors RPC request failed");
  }
}

export function resolveNetwork(config: NetworkConfig) {
  let url: URL;
  switch (config.network) {
    case "localnet":
      url = parseRpcUrl(config.rpcUrl ?? "http://127.0.0.1:8899");
      if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
          !["http:", "https:"].includes(url.protocol)) {
        throw new Error("Localnet requires a loopback HTTP(S) RPC URL");
      }
      break;
    case "devnet":
      url = parseRpcUrl(config.rpcUrl ?? "https://api.devnet.solana.com");
      if (url.protocol !== "https:") throw new Error("Devnet requires an HTTPS RPC URL");
      break;
    default: throw new Error("Unsupported Sors network");
  }
  expectedGenesis(config);
  return {
    ...config,
    rpcUrl: url.href,
    programId: config.programId ?? SORS_PROGRAM_ID,
    commitment: config.commitment ?? "confirmed",
  } as const;
}

export async function verifyNetwork(config: NetworkIdentity, rpc: Pick<Connection, "getGenesisHash">): Promise<void> {
  const expected = expectedGenesis(config);
  let genesis: string;
  try {
    genesis = await rpc.getGenesisHash();
  } catch (error) {
    throw new Error(error instanceof Error ? redactRpcUrls(error.message) : "Sors RPC genesis check failed");
  }
  if (genesis !== expected) {
    throw new Error("RPC genesis hash does not match the configured Sors network");
  }
}

export async function connectSors(config: NetworkConfig, { readTransport, transactionTransport }: {
  readTransport?: typeof fetch;
  transactionTransport?: typeof fetch;
} = {}) {
  const network = resolveNetwork(config);
  const connection = new Connection(network.rpcUrl, {
    commitment: network.commitment,
    disableRetryOnRateLimit: Boolean(transactionTransport),
    fetch: (input, init) => fetchRpc(input, init, transactionTransport),
  });
  const readConnection = readTransport ? new Connection(network.rpcUrl, {
    commitment: network.commitment, disableRetryOnRateLimit: true,
    fetch: (input, init) => fetchRpc(input, init, readTransport),
  }) : connection;
  await verifyNetwork(network, readConnection);
  return {
    connection,
    readConnection,
    programId: network.programId,
    async prepareTransaction(feePayer: PublicKey, instructions: readonly TransactionInstruction[]) {
      await verifyNetwork(network, connection);
      const latest = await connection.getLatestBlockhash(network.commitment);
      return buildTransaction(feePayer, latest, instructions);
    },
  };
}

export function buildTransaction(
  feePayer: PublicKey,
  lifetime: { blockhash: string; lastValidBlockHeight: number },
  instructions: readonly TransactionInstruction[],
): Transaction {
  return new Transaction({ feePayer, ...lifetime }).add(...instructions);
}
