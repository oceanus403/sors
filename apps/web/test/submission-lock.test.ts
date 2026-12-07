import assert from "node:assert/strict";
import { test } from "node:test";
import { withSubmissionLock } from "../src/lib/submission-lock.ts";

test("storage fallback replaces malformed leases inside compare-and-set", async () => {
  const scope = "devnet:wallet";
  const key = `sors:submission:${scope}`;
  const now = 1_000;
  const malformed = [
    { expires: now + 100 },
    { owner: "", expires: now + 100 },
    { owner: "corrupt", expires: String(now + 100) },
    { owner: "corrupt", expires: now + 100.5 },
    { owner: "corrupt", expires: Infinity },
    { owner: "corrupt", expires: Number.MAX_SAFE_INTEGER + 1 },
  ];
  for (const invalid of malformed) {
    let stored: unknown = invalid;
    const acquired = await withSubmissionLock(scope, async (lock) => {
      assert.deepEqual(stored, { owner: "new", expires: now + 120_000, sequence: 1 });
      await lock.run(() => {});
    }, {
      locks: null, now: () => now, token: () => "new", heartbeat: () => () => {},
      async compareAndSet<T>(actualKey: string, update: (current?: unknown) => { next?: unknown; result: T }) {
        assert.equal(actualKey, key);
        const { next, result } = update(stored);
        stored = next;
        return result;
      },
    });
    assert.equal(acquired, true);
    assert.equal(stored, undefined);
  }
});

function leaseStorage(initial?: unknown) {
  let stored = initial;
  return {
    read: () => stored,
    async compareAndSet<T>(_key: string, update: (current?: unknown) => { next?: unknown; result: T }) {
      const { next, result } = update(stored);
      stored = next;
      return result;
    },
  };
}

test("storage fallback recovers an inactive far-future lease after the monotonic TTL and margin", async () => {
  const lease = { owner: "other", expires: Number.MAX_SAFE_INTEGER };
  const storage = leaseStorage(lease);
  let monotonic = 0;
  const options = {
    locks: null, now: () => 1_000, monotonicNow: () => monotonic, token: () => "new",
    heartbeat: () => () => {}, compareAndSet: storage.compareAndSet,
  };
  const unexpected = async () => { assert.fail("Took a live lease"); };
  assert.equal(await withSubmissionLock("devnet:stale", unexpected, options), false);
  monotonic = 135_000;
  assert.equal(await withSubmissionLock("devnet:stale", unexpected, options), false);
  assert.deepEqual(storage.read(), lease);
  monotonic++;
  assert.equal(await withSubmissionLock("devnet:stale", async () => {
    assert.deepEqual(storage.read(), { owner: "new", expires: 121_000, sequence: 1 });
  }, options), true);
});

test("storage fallback does not take a renewing far-future lease even when wall time stands still", async () => {
  const storage = leaseStorage();
  let monotonic = 0;
  let renew!: () => Promise<void>;
  const scope = "devnet:renewing";
  const options = { locks: null, monotonicNow: () => monotonic, compareAndSet: storage.compareAndSet };
  const contend = () => withSubmissionLock(scope, async () => assert.fail("Took a renewing lease"), {
    ...options, now: () => 1_000, token: () => "contender",
  });
  assert.equal(await withSubmissionLock(scope, async () => {
    assert.equal(await contend(), false);
    for (let tick = 1; tick <= 10; tick++) {
      monotonic += 15_000;
      await renew();
    }
    assert.deepEqual(storage.read(), { owner: "owner", expires: 1_120_000, sequence: 11 });
    assert.equal(await contend(), false);
  }, {
    ...options, now: () => 1_000_000, token: () => "owner",
    heartbeat(callback) { renew = callback; return () => {}; },
  }), true);
});

test("only one contender replaces an inactive lease in a compare-and-set race", async () => {
  const storage = leaseStorage({ owner: "stale", expires: Number.MAX_SAFE_INTEGER, sequence: 1 });
  let monotonic = 0;
  const scope = "devnet:race";
  const options = {
    locks: null, now: () => 1_000, monotonicNow: () => monotonic,
    heartbeat: () => () => {}, compareAndSet: storage.compareAndSet,
  };
  const unexpected = async () => { assert.fail("Took the lease before observing inactivity"); };
  assert.equal(await withSubmissionLock(scope, unexpected, { ...options, token: () => "first" }), false);
  assert.equal(await withSubmissionLock(scope, unexpected, { ...options, token: () => "second" }), false);
  monotonic = 135_001;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let attempts = 0;
  const compareAndSet: typeof storage.compareAndSet = async (key, update) => {
    const result = await storage.compareAndSet(key, update);
    if (++attempts === 2) release();
    return result;
  };
  const winners: string[] = [];
  const contenders = ["first", "second"].map((owner) => withSubmissionLock(scope, async () => {
    winners.push(owner);
    await gate;
  }, { ...options, compareAndSet, token: () => owner }));
  assert.deepEqual((await Promise.all(contenders)).sort(), [false, true]);
  assert.equal(winners.length, 1);
  assert.equal(storage.read(), undefined);
});

test("storage fallback locks by scope and rejects writes from an expired owner", async () => {
  const entries = new Map<string, unknown>();
  let now = 0, counter = 0;
  const heartbeats = new Set<() => Promise<void>>();
  const options = {
    locks: null, now: () => now, token: () => String(++counter),
    heartbeat(renew: () => Promise<void>) {
      heartbeats.add(renew);
      return () => { heartbeats.delete(renew); };
    },
    async compareAndSet<T>(key: string, update: (current?: unknown) => { next?: unknown; result: T }) {
      const { next, result } = update(entries.get(key));
      if (next !== undefined) entries.set(key, next);
      else entries.delete(key);
      return result;
    },
  };
  let unblock!: () => void;
  const gate = new Promise<void>((resolve) => { unblock = resolve; });
  let checked!: () => void;
  const ready = new Promise<void>((resolve) => { checked = resolve; });
  let writes = 0;
  const old = withSubmissionLock("devnet:wallet-a", async (lock) => {
    checked();
    await gate;
    await assert.rejects(lock.run(() => { writes++; }), /Submission lock expired/);
  }, options);
  await ready;
  const unexpected = async () => { assert.fail("Another tab already owns this scope"); };
  assert.equal(await withSubmissionLock("devnet:wallet-a", unexpected, options), false);
  assert.equal(await withSubmissionLock("devnet:wallet-b", async () => {}, options), true);
  assert.equal(await withSubmissionLock("localnet:genesis:wallet-a", async () => {}, options), true);

  now = 120_001;
  assert.equal(await withSubmissionLock("devnet:wallet-a", async (lock) => {
    unblock();
    assert.equal(await old, true);
    assert.equal(await withSubmissionLock("devnet:wallet-a", unexpected, options), false);
    await lock.run(() => { writes++; });
  }, options), true);
  assert.equal(writes, 1);
  assert.equal(entries.size, 0);
  assert.equal(heartbeats.size, 0);

  let settle!: () => void;
  const pending = new Promise<void>((resolve) => { settle = resolve; });
  let recovering!: () => void;
  const recovery = new Promise<void>((resolve) => { recovering = resolve; });
  const recoveringOwner = withSubmissionLock("devnet:wallet-a", async (lock) => {
    recovering();
    await pending;
    await lock.run(() => { writes++; });
  }, options);
  await recovery;
  for (let tick = 0; tick < 9; tick++) {
    now += 15_000;
    for (const renew of heartbeats) await renew();
  }
  assert.equal(await withSubmissionLock("devnet:wallet-a", unexpected, options), false);
  now += 120_001;
  settle();
  assert.equal(await recoveringOwner, true);
  assert.equal(writes, 2);
  assert.equal(entries.size, 0);
  assert.equal(heartbeats.size, 0);
});
