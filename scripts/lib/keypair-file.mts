import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import type { Stats } from "node:fs";

function assertPrivateFile(stats: Stats): void {
  if (!stats.isFile()) throw new Error("Keypair path must refer to a regular file");
  if ((stats.mode & 0o077) !== 0) throw new Error("Keypair file must be accessible only to its owner (chmod 600)");
}

export function readKeypairFile(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    assertPrivateFile(fstatSync(fd));
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

export function readKeypairBytes(path: string): Uint8Array {
  const text = readKeypairFile(path);
  try {
    const bytes: unknown = JSON.parse(text);
    if (!Array.isArray(bytes) || bytes.length !== 64 || !bytes.every(b => Number.isInteger(b) && b >= 0 && b <= 255)) throw 0;
    return Uint8Array.from(bytes);
  } catch {
    throw new Error("Keypair file is not a valid Solana keypair");
  }
}

if (import.meta.main) readKeypairBytes(process.argv[2]);
