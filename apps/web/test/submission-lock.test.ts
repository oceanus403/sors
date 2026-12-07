import assert from "node:assert/strict";
import { test } from "node:test";
import { withSubmissionLock } from "../src/lib/submission-lock.ts";

test("storage fallback locks by scope and rejects writes from an expired owner", async () => {
  type Lease = { owner: string; expires: number };
  const entries = new Map<string, Lease>();
  let now = 0, counter = 0;
  const heartbeats = new Set<() => Promise<void>>();
  const options = {
    locks: null, now: () => now, token: () => String(++counter),
    heartbeat(renew: () => Promise<void>) {
      heartbeats.add(renew);
      return () => { heartbeats.delete(renew); };
    },
    async compareAndSet<T>(key: string, update: (current?: Lease) => { next?: Lease; result: T }) {
      const { next, result } = update(entries.get(key));
      if (next) entries.set(key, next);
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
