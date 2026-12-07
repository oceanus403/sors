import { DisplayError } from "./errors.ts";

type Lease = { owner: string; expires: number };
const leaseDuration = 120_000;
const heartbeatInterval = 15_000;
type CompareAndSet = <T>(key: string, update: (current?: Lease) => { next?: Lease; result: T }) => Promise<T>;
export type SubmissionLock = { run: <T>(operation: () => T) => Promise<T> };

function compareAndSetInStorage<T>(key: string, update: (current?: Lease) => { next?: Lease; result: T }): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("sors-submission-locks", 1);
    open.onupgradeneeded = () => { open.result.createObjectStore("leases"); };
    open.onerror = open.onblocked = () => reject(new DisplayError("Unable to lock submissions across tabs."));
    open.onsuccess = () => {
      const db = open.result;
      const transaction = db.transaction("leases", "readwrite");
      const store = transaction.objectStore("leases");
      const read = store.get(key);
      let result: T;
      let failure: unknown;
      read.onsuccess = () => {
        try {
          const change = update(read.result as Lease | undefined);
          result = change.result;
          if (change.next) store.put(change.next, key);
          else store.delete(key);
        } catch (error) {
          failure = error;
          transaction.abort();
        }
      };
      transaction.oncomplete = () => { db.close(); resolve(result); };
      transaction.onabort = () => {
        db.close();
        reject(failure ?? new DisplayError("Unable to lock submissions across tabs."));
      };
    };
  });
}

export async function withSubmissionLock(scope: string, work: (lock: SubmissionLock) => Promise<void>, {
  locks = globalThis.navigator?.locks, compareAndSet = compareAndSetInStorage, now = Date.now, token = () => crypto.randomUUID(),
  heartbeat = (renew: () => Promise<void>) => {
    const timer = setInterval(() => { void renew().catch(() => {}); }, heartbeatInterval);
    return () => clearInterval(timer);
  },
}: { locks?: Pick<LockManager, "request"> | null; compareAndSet?: CompareAndSet; now?: () => number; token?: () => string;
  heartbeat?: (renew: () => Promise<void>) => () => void } = {}) {
  const key = `sors:submission:${scope}`;
  if (locks) return locks.request(key, { ifAvailable: true }, async (lock) => {
    if (!lock) return false;
    await work({ run: async (operation) => operation() });
    return true;
  });

  const owner = token();
  const lease = () => ({ owner, expires: now() + leaseDuration });
  const acquired = await compareAndSet(key, (current) => current && current.expires > now()
    ? { next: current, result: false } : { next: lease(), result: true });
  if (!acquired) return false;
  const stopHeartbeat = heartbeat(() => compareAndSet(key, (current) => ({
    next: current?.owner === owner ? lease() : current, result: undefined,
  })));
  try {
    await work({
      run: (operation) => compareAndSet(key, (current) => {
        if (current?.owner !== owner) throw new DisplayError("Submission lock expired. Review again.");
        return { next: lease(), result: operation() };
      }),
    });
    return true;
  } finally {
    stopHeartbeat();
    await compareAndSet(key, (current) => ({ next: current?.owner === owner ? undefined : current, result: undefined }));
  }
}
