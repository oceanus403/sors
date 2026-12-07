type Options = {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
  visible?: () => boolean;
  spacing?: number;
  initialBurst?: number;
  onBackoff?: (lastGoodAt: number | null) => void;
  onRecovery?: () => void;
};

type Request = { id: string; method: string; params?: unknown };
type Reply = { id?: string; error?: { code?: number; message?: string } };
type Result = { status: number; statusText: string; body: string; reply?: Reply };

const reads = new Set([
  "getAccountInfo", "getMultipleAccounts", "getProgramAccounts", "getTokenAccountsByOwner", "getBalance", "getGenesisHash",
  "getSignaturesForAddress", "getTransaction", "getLatestBlockhash", "getSignatureStatuses", "getBlockHeight",
]);
const confirmationReads = new Set(["getSignatureStatuses", "getBlockHeight", "getGenesisHash", "getTransaction"]);
export const rpcStatusDeadline = 15_000;

function abortable<T>(job: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return job;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    void job.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

function limited(status: number, error?: Reply["error"]) {
  return status === 429 || error?.code === 429 ||
    /rate.limit|too many requests|request limit/i.test(error?.message ?? "");
}

type PrepareBroadcast = () => Promise<() => void>;
export type GuardBroadcast = (encoded: string, prepare: PrepareBroadcast, rejected: () => void) => () => void;

export function createRpcTransports({
  fetch = globalThis.fetch, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now = Date.now,
  random = Math.random, visible = () => !document.hidden, spacing = 0, initialBurst = 1, onBackoff, onRecovery,
}: Options = {}) {
  const pending = new Map<string, { id: string; job: Promise<Result> }>();
  const broadcasts = new Map<string, { prepare: PrepareBroadcast; rejected: () => void }>();
  const guardBroadcast: GuardBroadcast = (encoded, prepare, rejected) => {
    const guard = { prepare, rejected };
    broadcasts.set(encoded, guard);
    return () => { if (broadcasts.get(encoded) === guard) broadcasts.delete(encoded); };
  };
  let lastGoodAt: number | null = null;
  let cooldown = 0;
  let nextStart = 0;
  let queue = Promise.resolve();
  async function run(input: RequestInfo | URL, init: RequestInit | undefined, active: boolean, send = false,
    guard?: { prepare: PrepareBroadcast; rejected: () => void }): Promise<Result> {
    const available = () => active || visible();
    for (let attempt = 0; ; attempt++) {
      const turn = queue.then(async () => {
        init?.signal?.throwIfAborted();
        for (let delay = Math.max(nextStart, cooldown) - now(); delay > 0; delay = Math.max(nextStart, cooldown) - now()) {
          await abortable(sleep(delay), init?.signal ?? undefined);
        }
        if (!available()) throw new Error("RPC reads are paused while the page is hidden.");
        if (initialBurst > 1) initialBurst--;
        else nextStart = now() + spacing;
      });
      queue = turn.catch(() => {});
      await turn;
      init?.signal?.throwIfAborted();
      if (guard) (await guard.prepare())();
      const response = await abortable(fetch(input, init), init?.signal ?? undefined);
      const body = await abortable(response.text(), init?.signal ?? undefined);
      let reply: Reply | undefined;
      if (response.ok) {
        try { reply = JSON.parse(body) as Reply; } catch { /* The redacting transport validates the response. */ }
      }
      const rejected = send && (response.status === 429 || response.status === 503);
      if (!rejected && (send || !limited(response.status, reply?.error))) {
        if (response.ok && reply && !reply.error) {
          lastGoodAt = now();
          if (cooldown && cooldown <= lastGoodAt) { cooldown = 0; onRecovery?.(); }
        }
        return { status: response.status, statusText: response.statusText, body, reply };
      }
      const wait = Math.min(500 * 2 ** attempt, 4_000) * (1 + random() / 2);
      const retryAfter = response.headers.get("Retry-After");
      const advertised = retryAfter === null ? 0 : /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1_000 : Date.parse(retryAfter) - now();
      cooldown = Math.max(cooldown, now() + Math.max(wait, Math.min(60_000, advertised || 0)));
      onBackoff?.(lastGoodAt);
      if (send) {
        guard?.rejected();
        return { status: response.status, statusText: response.statusText, body, reply };
      }
      if (attempt === 3 || !available()) throw new Error("RPC reads are temporarily rate limited.");
    }
  }
  const transport = (active: boolean): typeof globalThis.fetch => async (input, init) => {
    let request: Request | undefined;
    if (typeof init?.body === "string") {
      try { request = JSON.parse(init.body) as Request; } catch { /* Non-RPC payload. */ }
    }
    if (!request || typeof request.id !== "string") return fetch(input, init);
    if (active && request.method === "sendTransaction") {
      const encoded = Array.isArray(request.params) ? request.params[0] : undefined;
      const { status, statusText, body } = await run(input, init, true, true, broadcasts.get(encoded));
      return new Response([204, 205, 304].includes(status) ? null : body, { status, statusText });
    }
    if (!reads.has(request.method)) return fetch(input, init);
    const key = JSON.stringify([active, request.method, request.params]);
    let entry = pending.get(key);
    if (!entry) {
      const controller = active && confirmationReads.has(request.method) ? new AbortController() : undefined;
      const signal = controller && init?.signal ? AbortSignal.any([controller.signal, init.signal]) : controller?.signal;
      const timer = controller && setTimeout(() => {
        pending.delete(key);
        controller.abort(new Error("RPC status read timed out."));
      }, rpcStatusDeadline);
      const job = run(input, signal ? { ...init, signal } : init, active);
      const tracked = { id: request.id, job: abortable(job, signal).finally(() => {
        clearTimeout(timer);
        if (pending.get(key) === tracked) pending.delete(key);
      }) };
      entry = tracked;
      pending.set(key, entry);
    }
    const { status, statusText, body, reply } = await entry.job;
    const output = reply?.id === entry.id && request.id !== entry.id ? JSON.stringify({ ...reply, id: request.id }) : body;
    return new Response([204, 205, 304].includes(status) ? null : output, { status, statusText });
  };
  return { read: transport(false), transaction: transport(true), guardBroadcast };
}

export function createReadTransport(options?: Options): typeof globalThis.fetch {
  return createRpcTransports(options).read;
}
