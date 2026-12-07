import { MAX_PROOF_DEPTH } from "@sors/sdk";
import { DisplayError } from "./lib/errors";

const MAX_SCENARIO_BYTES = 256 * 2 ** MAX_PROOF_DEPTH;

export async function readScenarioFixture(file: File): Promise<unknown> {
  if (file.size > MAX_SCENARIO_BYTES) {
    throw new DisplayError(`Scenario fixture exceeds ${MAX_SCENARIO_BYTES / 2 ** 20} MiB.`);
  }
  try {
    return JSON.parse(await file.text());
  } catch {
    throw new DisplayError("Could not read the scenario fixture as JSON.");
  }
}
