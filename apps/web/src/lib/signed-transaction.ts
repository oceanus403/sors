import { Transaction, type PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import { DisplayError } from "./errors.ts";

export function verifySignedTransaction(returned: Uint8Array, expectedMessage: Uint8Array, signer: PublicKey) {
  const bytes = new Uint8Array(returned);
  let transaction: Transaction;
  let message: Uint8Array;
  try {
    transaction = Transaction.from(bytes);
    message = transaction.serializeMessage();
  } catch {
    throw new DisplayError("Wallet returned an invalid signed transaction. Transaction was not submitted.");
  }
  if (expectedMessage.length !== message.length || !expectedMessage.every((byte, index) => byte === message[index])) {
    throw new DisplayError("Wallet changed the transaction message. Transaction was not submitted.");
  }
  const signature = transaction.signatures.find(({ publicKey }) => publicKey.equals(signer))?.signature;
  if (!signature || !transaction.verifySignatures()) {
    throw new DisplayError("Wallet returned an invalid signature. Transaction was not submitted.");
  }
  return { bytes, signature: bs58.encode(signature) };
}
