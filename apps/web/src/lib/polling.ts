export function startPolling(read: () => Promise<void>, schedule: (tick: () => void) => () => void, visible: () => boolean) {
  let reading = false;
  let live = true;
  async function tick() {
    if (!live || reading) return;
    reading = true;
    try { await read(); } catch { /* A failed refresh must not reject a timer callback. */ } finally { reading = false; }
  }
  if (visible()) void tick();
  const stop = schedule(() => { if (visible()) void tick(); });
  return () => { live = false; stop(); };
}

export function pollVisible(read: () => Promise<void>, interval = 30_000) {
  return startPolling(read, (tick) => {
    const timer = window.setInterval(tick, interval);
    window.addEventListener("focus", tick);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", tick);
      document.removeEventListener("visibilitychange", tick);
    };
  }, () => !document.hidden);
}

export type ReadSnapshot<T> = { data?: T; updatedAt: number | null; stale: boolean; revision: number };

export function createSharedPolls(schedule = pollVisible, now = Date.now, visible = () => !document.hidden) {
  type Listener<T> = { read: () => Promise<T>; update: (state: ReadSnapshot<T>) => void; revision: number };
  type Entry<T> = {
    listeners: Set<Listener<T>>; state: ReadSnapshot<T>; stop?: () => void; running: boolean;
  };
  const scopes = new WeakMap<object, Map<string, Entry<unknown>>>();
  return function subscribe<T>(scope: object, key: string, listener: Listener<T>, interval?: number) {
    let entries = scopes.get(scope);
    if (!entries) scopes.set(scope, entries = new Map());
    let entry = entries.get(key) as Entry<T> | undefined;
    if (!entry) {
      entry = { listeners: new Set(), state: { updatedAt: null, stale: false, revision: -1 }, running: false };
      entries.set(key, entry as Entry<unknown>);
    }
    const current = entry;
    current.listeners.add(listener);
    listener.update(current.state);
    async function tick() {
      if (current.running || !visible()) return;
      const latest = [...current.listeners].reduce<Listener<T> | undefined>((best, item) =>
        !best || item.revision >= best.revision ? item : best, undefined);
      if (!latest) return;
      current.running = true;
      try {
        current.state = { data: await latest.read(), updatedAt: now(), stale: false, revision: latest.revision };
      } catch {
        current.state = { ...current.state, stale: true };
      } finally {
        current.running = false;
      }
      for (const { update } of current.listeners) update(current.state);
      if ([...current.listeners].some((item) => item.revision > latest.revision)) void tick();
    }
    if (!current.stop) current.stop = schedule(tick, interval);
    else if (listener.revision > current.state.revision && current.state.updatedAt !== null) void tick();
    return () => {
      current.listeners.delete(listener);
      if (current.listeners.size) return;
      current.stop?.();
      current.stop = undefined;
      if (entries.size > 128) {
        for (const [id, idle] of entries) {
          if (!idle.listeners.size && !idle.running) entries.delete(id);
          if (entries.size <= 128) break;
        }
      }
    };
  };
}
