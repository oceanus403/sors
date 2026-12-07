import { useEffect, useRef, useState } from "react";
import { createSharedPolls, type ReadSnapshot } from "../polling.ts";

const subscribe = createSharedPolls();

export function useRead<T>(scope: object | null | undefined, key: string, revision: number, read: () => Promise<T>, interval?: number) {
  const latest = useRef(read);
  useEffect(() => { latest.current = read; }, [read]);
  const [snapshot, setSnapshot] = useState<{ scope: object; key: string; state: ReadSnapshot<T> }>();
  useEffect(() => {
    if (!scope) return;
    return subscribe<T>(scope, key, {
      read: () => latest.current(), update: (state) => setSnapshot({ scope, key, state }), revision,
    }, interval);
  }, [scope, key, revision, interval]);
  return scope && snapshot?.scope === scope && snapshot.key === key ? snapshot.state : undefined;
}
