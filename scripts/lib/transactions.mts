import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
import { ComputeBudgetProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import type { Connection, Keypair, TransactionInstruction } from "@solana/web3.js";
import { getSorsIdl } from "@sors/sdk";

export const PACKET_BYTES = 1232;
export const COMPUTE_UNITS = 1_400_000;

export function transactionRunner(
  connection: Pick<Connection, "getLatestBlockhash" | "simulateTransaction" | "sendRawTransaction" | "getTransaction">,
  payer: Keypair, measure: boolean, checkGenesis: () => Promise<void>, log = console.log,
) {
  const rows: Record<string, unknown>[] = [];

  async function send(n: number | null, operation: string, instruction: TransactionInstruction | readonly TransactionInstruction[],
    options: { setup?: boolean; error?: string } = {}) {
    await checkGenesis();
    const { blockhash } = await connection.getLatestBlockhash();
    const message = new TransactionMessage({
      payerKey: payer.publicKey, recentBlockhash: blockhash,
      instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: COMPUTE_UNITS }),
        ...("programId" in instruction ? [instruction] : instruction)],
    }).compileToLegacyMessage();
    const tx = new VersionedTransaction(message);
    tx.sign([payer]);
    const wire = tx.serialize();
    assert.ok(wire.length <= PACKET_BYTES,
      `FAIL n=${n} ${operation}: ${wire.length} bytes exceeds ${PACKET_BYTES}-byte packet limit`);

    const custom = options.error && getSorsIdl().errors?.find(entry => entry.name === options.error);
    assert.ok(!options.error || custom, `Unknown program error: ${options.error}`);
    const expected = custom ? { InstructionError: [1, { Custom: custom.code }] } : null;
    const simulation = measure ? (await connection.simulateTransaction(tx, { sigVerify: true, commitment: "confirmed" })).value : null;
    if (simulation) assert.deepEqual(simulation.err, expected,
      `FAIL n=${n} ${operation} simulation (${wire.length} bytes, ${simulation.unitsConsumed} CU): ${simulation.logs?.join("\n")}`);

    const signature = await connection.sendRawTransaction(wire, { skipPreflight: true, maxRetries: 3 });
    log(`n=${n ?? "-"} ${operation}: ${signature}`);
    const deadline = Date.now() + 45_000;
    for (;;) {
      const confirmed = await connection.getTransaction(signature, {
        commitment: "confirmed", maxSupportedTransactionVersion: 0,
      });
      if (confirmed?.meta) {
        const meta = confirmed.meta;
        assert.deepEqual(meta.err, expected,
          `FAIL n=${n} ${operation} on chain (${wire.length} bytes, ${meta.computeUnitsConsumed} CU): ${meta.logMessages?.join("\n")}`);
        assert.ok(meta.computeUnitsConsumed !== undefined && meta.computeUnitsConsumed <= COMPUTE_UNITS,
          `FAIL n=${n} ${operation}: ${meta.computeUnitsConsumed} CU (limit ${COMPUTE_UNITS})`);
        if (measure) {
          assert.ok(simulation?.unitsConsumed !== undefined);
          rows.push({
            n, operation, setup: options.setup ?? false,
            outcome: options.error ?? "success",
            requestedCu: COMPUTE_UNITS, simulatedCu: simulation.unitsConsumed, usedCu: meta.computeUnitsConsumed,
            transactionBytes: wire.length, accounts: message.accountKeys.length,
            writableAccounts: message.accountKeys.filter((_, i) => message.isAccountWritable(i)).length,
            signatures: tx.signatures.length, feeLamports: meta.fee,
            baseFeeLamports: meta.fee, priorityFeeLamports: 0,
            setupRentLamports: options.setup ? meta.preBalances[0] - meta.postBalances[0] - meta.fee : null,
          });
        }
        return signature;
      }
      assert.ok(Date.now() < deadline, `Timed out waiting for n=${n} ${operation} ${signature}`);
      await setTimeout(250);
    }
  }
  return { send, rows };
}
