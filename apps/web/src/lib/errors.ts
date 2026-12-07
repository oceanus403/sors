import { AnchorError } from "@anchor-lang/core";
import { getSorsIdl } from "@sors/sdk";
import type { PublicKey } from "@solana/web3.js";
import { DisplayError } from "./display-error.ts";

export { DisplayError };
export class WalletRejected extends DisplayError {}
export class GroupUnavailable extends DisplayError {}

const programErrors = new Map(getSorsIdl().errors?.map((error) => [error.code, error]));
const limit = 240;

export function errorText(cause: unknown, fallback = "Transaction failed."): string {
  return (cause instanceof DisplayError ? cause.message : fallback).slice(0, limit);
}

export function decodeError(program: PublicKey, cause: unknown, logs?: readonly string[]): string {
  const entries = logs ?? (cause && typeof cause === "object" && "logs" in cause && Array.isArray(cause.logs) ? cause.logs : []);
  try {
    if (entries.every((entry) => typeof entry === "string")) {
      const decoded = AnchorError.parse([...entries]);
      if (decoded?.program?.equals(program)) {
        const error = programErrors.get(decoded.error.errorCode.number);
        if (error) return errorText(new DisplayError(`${error.name} (${error.code}): ${error.msg}`));
      }
    }
  } catch {
    // RPC logs are untrusted.
  }
  return errorText(cause);
}
