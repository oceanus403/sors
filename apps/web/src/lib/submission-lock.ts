import { DisplayError } from "./errors.ts";

type Lease = { owner: string; expires: number; sequence: number };
const leaseDuration = 120_000;
const heartbeatInterval = 15_000;
const staleAfter = leaseDuration + heartbeatInterval;
const observations = new Map<string, { owner: string; sequence: number; since: number }>();
type CompareAndSet = <T>(key: string, update: (current?: unknown) => { next?: unknown; result: T }) => Promise<T>;
export type SubmissionLock = { run: <T>(operation: () => T) => Promise<T> };

function leaseField(value: unknown, field: keyof Lease): unknown {
  return value && typeof value === "object" && Object.hasOwn(value, field) ? (value as Record<string, unknown>)[field] : undefined;
}

function readLiveLease(value: unknown, now: number): Lease | undefined {
  const owner = leaseField(value, "owner");
  const expires = leaseField(value, "expires");
  if (typeof owner !== "string" || !owner || typeof expires !== "number" ||
      !Number.isSafeInteger(expires) || expires < 0 || expires <= now) return;
  const storedSequence = leaseField(value, "sequence");
  const sequence = storedSequence === undefined ? expires : storedSequence;
  if (typeof sequence === "number" && Number.isSafeInteger(sequence) && sequence >= 0) {
    return { owner, expires, sequence };
  }
}

function observedInactive(key: string, { owner, sequence }: Lease, time: number) {
  const seen = observations.get(key);
  if (seen?.owner === owner && seen.sequence === sequence) return time - seen.since > staleAfter;
  observations.set(key, { owner, sequence, since: time });
  return false;
}

function compareAndSetInStorage<T>(key: string, update: (current?: unknown) => { next?: unknown; result: T }): Promise<T> {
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
          const change = update(read.result);
          result = change.result;
          if (change.next !== undefined) store.put(change.next, key);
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
  monotonicNow = () => performance.now(),
  heartbeat = (renew: () => Promise<void>) => {
    const timer = setInterval(() => { void renew().catch(() => {}); }, heartbeatInterval);
    return () => clearInterval(timer);
  },
}: { locks?: Pick<LockManager, "request"> | null; compareAndSet?: CompareAndSet; now?: () => number; token?: () => string;
  monotonicNow?: () => number;
  heartbeat?: (renew: () => Promise<void>) => () => void } = {}) {
  const key = `sors:submission:${scope}`;
  if (locks) return locks.request(key, { ifAvailable: true }, async (lock) => {
    if (!lock) return false;
    await work({ run: async (operation) => operation() });
    return true;
  });

  const owner = token();
  let sequence = 0;
  const lease = (time = now()): Lease => ({ owner, expires: time + leaseDuration, sequence: ++sequence });
  const owns = (current: unknown) => leaseField(current, "owner") === owner;
  const acquired = await compareAndSet(key, (current) => {
    const time = now();
    const live = readLiveLease(current, time);
    if (live && live.owner !== owner && !observedInactive(key, live, monotonicNow())) {
      return { next: current, result: false };
    }
    observations.delete(key);
    return { next: lease(time), result: true };
  });
  if (!acquired) return false;
  const stopHeartbeat = heartbeat(() => compareAndSet(key, (current) => ({
    next: owns(current) ? lease() : current, result: undefined,
  })));
  try {
    await work({
      run: (operation) => compareAndSet(key, (current) => {
        if (!owns(current)) throw new DisplayError("Submission lock expired. Review again.");
        return { next: lease(), result: operation() };
      }),
    });
    return true;
  } finally {
    stopHeartbeat();
    await compareAndSet(key, (current) => ({ next: owns(current) ? undefined : current, result: undefined }));
  }
}
