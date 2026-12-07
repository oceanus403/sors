import assert from "node:assert/strict";
import { test } from "node:test";
import { PublicKey } from "@solana/web3.js";
import { batchAccountReads } from "../src/lib/account-reads.ts";
import { createSharedPolls, startPolling } from "../src/lib/polling.ts";
import { createReadTransport, createRpcTransports } from "../src/lib/read-transport.ts";

const request = (id: string, method = "getGenesisHash", params: unknown[] = []) =>
  ({ body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });

test("a stalled coalesced status read is aborted and the next check starts a fresh RPC", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  let signal: AbortSignal | null | undefined;
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => { started = resolve; });
  const { transaction } = createRpcTransports({ visible: () => true, fetch: async (_input, init) => {
    if (++calls === 1) {
      signal = init?.signal;
      started();
      return new Promise<Response>(() => {});
    }
    return Response.json({ id: "fresh", result: "ok" });
  } });
  const status = (id: string) => transaction("https://rpc.example", request(id, "getSignatureStatuses", [["signed"]]));
  const stalled = assert.rejects(status("stalled"), /RPC status read timed out/);
  const coalesced = assert.rejects(status("coalesced"), /RPC status read timed out/);
  await waiting;
  assert.equal(calls, 1);
  t.mock.timers.tick(15_000);
  assert.equal(signal?.aborted, true);
  assert.deepEqual(await (await status("fresh")).json(), { id: "fresh", result: "ok" });
  await Promise.all([stalled, coalesced]);
  assert.equal(calls, 2);
});

test("a throttled submission shares its cooldown with foreground reads without retrying the write itself", async () => {
  let clock = 0;
  const requests: [string, number][] = [];
  const { read, transaction } = createRpcTransports({
    visible: () => true, now: () => clock, sleep: async (ms) => { clock += ms; },
    fetch: async (_url, init) => {
      const { id, method } = JSON.parse(String(init?.body));
      requests.push([method, clock]);
      return method === "sendTransaction"
        ? new Response("limited", { status: 429, headers: { "Retry-After": "10" } })
        : Response.json({ id, result: "ok" });
    },
  });
  const endpoint = "https://rpc.example";
  assert.equal((await transaction(endpoint, request("1", "sendTransaction"))).status, 429);
  assert.equal((await read(endpoint, request("2"))).status, 200);
  assert.deepEqual(requests, [["sendTransaction", 0], ["getGenesisHash", 10_000]]);
});

test("the transport shares identical reads and preserves each RPC id without retrying sends", async () => {
  let calls = 0;
  const transport = createReadTransport({ visible: () => true, fetch: async (_input, init) => {
    calls++;
    const { id, method } = JSON.parse(String(init?.body));
    return method === "sendTransaction" ? new Response("limited", { status: 429 }) : Response.json({ id, result: "ok" });
  } });
  const endpoint = "https://rpc.example";
  const [a, b, c] = await Promise.all([
    transport(endpoint, request("a")), transport(endpoint, request("b")), transport(endpoint, request("c", "getBalance", ["wallet"])),
  ]);
  assert.deepEqual(await Promise.all([a.json(), b.json(), c.json()]), ["a", "b", "c"].map((id) => ({ id, result: "ok" })));
  assert.equal(calls, 2);
  assert.equal((await transport(endpoint, request("d", "sendTransaction"))).status, 429);
  assert.equal(calls, 3);
});

test("a bounded initial read burst avoids the cold-load waterfall before applying steady spacing", async () => {
  let timestamp = 0;
  const starts: number[] = [];
  const transport = createReadTransport({
    initialBurst: 3, spacing: 280, visible: () => true, now: () => timestamp,
    sleep: async (delay) => { timestamp += delay; },
    fetch: async (_url, init) => {
      starts.push(timestamp);
      return Response.json({ id: JSON.parse(String(init?.body)).id, result: "ok" });
    },
  });
  for (const method of ["getGenesisHash", "getAccountInfo", "getProgramAccounts", "getBlockHeight", "getLatestBlockhash"]) {
    await transport("https://rpc.example", request(method, method));
  }
  assert.deepEqual(starts, [0, 0, 0, 280, 560]);
});

test("HTTP and JSON-RPC rate limits back off exponentially with bounded jitter and retries", async () => {
  for (const random of [0, 0.999]) {
    let now = 0, attempts = 0;
    const delays: number[] = [];
    const backoff: (number | null)[] = [];
    const transport = createReadTransport({
      visible: () => true, random: () => random, now: () => now, onBackoff: (lastGoodAt) => backoff.push(lastGoodAt),
      sleep: async (delay) => { delays.push(delay); now += delay; },
      fetch: async () => {
        attempts++;
        return attempts % 2 === 1 ? new Response("limited", { status: 429 })
          : Response.json({ id: "a", error: { code: -32005, message: "Too many requests" } });
      },
    });
    await assert.rejects(transport("https://rpc.example", request("a")), /temporarily rate limited/);
    assert.equal(attempts, 4);
    assert.deepEqual(backoff, [null, null, null, null]);
    assert.equal(delays.length, 3);
    delays.forEach((delay, index) => assert(delay >= 500 * 2 ** index && delay <= 750 * 2 ** index));
  }
});

test("the shared poll pauses while hidden, uses one timer per set, and retains timestamped data after a failure", async () => {
  let visible = false, schedules = 0, stops = 0, calls = 0, now = 123;
  let fail = false;
  let tick!: () => void;
  const subscribe = createSharedPolls((read) => {
    schedules++;
    return startPolling(read, (callback) => { tick = callback; return () => { stops++; }; }, () => visible);
  }, () => now, () => visible);
  const scope = {};
  const snapshots: unknown[] = [];
  const listener = { revision: 0, read: async () => {
    calls++;
    if (fail) throw Error("rate limited");
    return "data";
  }, update: (snapshot: unknown) => snapshots.push(snapshot) };
  const stopFirst = subscribe(scope, "account-set", listener);
  const stopSecond = subscribe(scope, "account-set", { ...listener });
  tick();
  assert.deepEqual([calls, schedules], [0, 1]);
  visible = true;
  tick();
  tick();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.deepEqual(snapshots.at(-1), { data: "data", updatedAt: 123, stale: false, revision: 0 });
  now = 456;
  fail = true;
  tick();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(snapshots.at(-1), { data: "data", updatedAt: 123, stale: true, revision: 0 });
  stopFirst();
  assert.equal(stops, 0);
  stopSecond();
  assert.equal(stops, 1);
});

test("overlapping single accounts and account sets share batched RPC reads of at most 100 keys", async () => {
  const keys = Array.from({ length: 103 }, (_, i) => new PublicKey(new Uint8Array(32).fill(i)));
  const batches: string[][] = [];
  const read = batchAccountReads({ getMultipleAccountsInfo: async (batch) => {
    batches.push(batch.map((key) => key.toBase58()));
    return batch.map(() => null);
  } });
  const [first, second] = await Promise.all([read(keys), read([keys[0], keys[102]])]);
  assert.deepEqual(first, Array(103).fill(null));
  assert.deepEqual(second, [null, null]);
  assert.deepEqual(batches.map((batch) => batch.length), [100, 3]);
  assert.equal(new Set(batches.flat()).size, keys.length);
});
