import type { Rational, Status } from "../protocol";

export const discoveryProgram = "3UvifWcp8kiLD2ms8sojVax28GZeYTR5xPfehmiuE6M7";
const discriminator = [209, 249, 208, 63, 182, 89, 186, 254];
const statuses: Status[] = ["Funding", "Open", "Frozen", "Resolved", "Canceled"];
const decoder = new TextDecoder();
const groupSize = 326;
const labelOffset = 27;
const expiryOffset = 79;
const strikesOffset = 87;
const liquidityOffset = 143;
const quantityOffset = 187;
const sliceLength = quantityOffset + 16;

export function listingParams(program: string) {
  return [program, {
    commitment: "confirmed", encoding: "base64",
    filters: [{ dataSize: groupSize }, { memcmp: { offset: 0, encoding: "base64", bytes: btoa(String.fromCharCode(...discriminator)) } }],
    dataSlice: { offset: 0, length: sliceLength },
  }];
}

export function decodeListing(data: Uint8Array) {
  if (data.length !== sliceLength || !discriminator.every((value, i) => data[i] === value) || data[8] !== 1) {
    throw new Error("Invalid market listing account.");
  }
  const status = statuses[data[10]];
  const outcomes = data[11];
  const labelLength = data[labelOffset - 1];
  if (!status || outcomes < 2 || outcomes > 8 || labelLength > 12) throw new Error("Invalid market listing fields.");
  const bytes = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const label = decoder.decode(data.subarray(labelOffset, labelOffset + labelLength));
  const expiry = bytes.getBigInt64(expiryOffset, true);
  const strikes = Array.from({ length: outcomes - 1 }, (_, i) => bytes.getBigUint64(strikesOffset + 8 * i, true));
  let above: Rational | null = null;
  if (outcomes === 2 && status === "Open") {
    const b = bytes.getBigUint64(liquidityOffset, true);
    if (b === 0n) throw new Error("Invalid market liquidity.");
    const difference = bytes.getBigInt64(quantityOffset + 8, true) - bytes.getBigInt64(quantityOffset, true);
    above = difference >= b ? { numerator: 1n, denominator: 1n }
      : difference <= -b ? { numerator: 0n, denominator: 1n }
      : { numerator: b + difference, denominator: 2n * b };
  }
  return { label, status, expiry, strikes, above };
}

export type Listing = ReturnType<typeof decodeListing> & { address: string };
