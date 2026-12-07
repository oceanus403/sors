import type { AccountInfo, Connection, PublicKey } from "@solana/web3.js";
import type { Buffer } from "buffer";

type AccountConnection = Pick<Connection, "getMultipleAccountsInfo">;
const readers = new WeakMap<AccountConnection, ReturnType<typeof createReader>>();

export function batchAccountReads(connection: AccountConnection) {
  const existing = readers.get(connection);
  if (existing) return existing;
  const reader = createReader(connection);
  readers.set(connection, reader);
  return reader;
}

function createReader(connection: AccountConnection) {
  type Account = AccountInfo<Buffer> | null;
  type Entry = { key: PublicKey; promise: Promise<Account>; resolve: (account: Account) => void; reject: (error: unknown) => void };
  const pending = new Map<string, Entry>();
  let queued: Entry[] = [];
  async function flush() {
    const entries = queued;
    queued = [];
    for (let offset = 0; offset < entries.length; offset += 100) {
      const batch = entries.slice(offset, offset + 100);
      try {
        const accounts = await connection.getMultipleAccountsInfo(batch.map(({ key }) => key), "confirmed");
        if (accounts.length !== batch.length) throw new Error("Incomplete RPC account batch.");
        batch.forEach(({ resolve }, index) => resolve(accounts[index]));
      } catch (error) {
        batch.forEach(({ reject }) => reject(error));
      } finally {
        batch.forEach(({ key }) => pending.delete(key.toBase58()));
      }
    }
  }
  return (keys: readonly PublicKey[]) => Promise.all(keys.map((key) => {
    const address = key.toBase58();
    const existing = pending.get(address);
    if (existing) return existing.promise;
    let resolve!: Entry["resolve"];
    let reject!: Entry["reject"];
    const promise = new Promise<Account>((accept, fail) => { resolve = accept; reject = fail; });
    const entry = { key, promise, resolve, reject };
    pending.set(address, entry);
    if (!queued.length) queueMicrotask(() => void flush());
    queued.push(entry);
    return promise;
  }));
}
