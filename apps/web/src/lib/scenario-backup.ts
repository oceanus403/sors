import type { ScenarioCommitment } from "../protocol";
import { DisplayError } from "./errors.ts";
import type { ScenarioProof } from "./create-market.ts";

const key = (group: string, root: string) => `sors:scenario:${group}:${root}`;

export function saveScenarioBackup({ group, expiry, leaf_index, depth, root, price, nonce, siblings }: ScenarioProof,
  storage: () => Pick<Storage, "setItem"> = () => localStorage) {
  try {
    storage().setItem(key(group, root), JSON.stringify({ group, expiry, leaf_index, depth, root, price, nonce, siblings }));
  } catch {
    throw new DisplayError("Could not save a browser backup. Keep the downloaded scenario file for settlement.");
  }
}

export function loadScenarioBackup(group: ScenarioCommitment, storage: () => Pick<Storage, "getItem"> = () => localStorage): unknown {
  try {
    const saved = storage().getItem(key(group.address.toBase58(), group.root));
    return saved === null ? null : JSON.parse(saved);
  } catch {
    throw new DisplayError("Could not read the scenario backup from this browser.");
  }
}
