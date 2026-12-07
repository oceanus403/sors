import { closeSync, constants, fstatSync, openSync, readFileSync, statSync } from "node:fs";
import type { Stats } from "node:fs";

function assertPrivateFile(stats: Stats): void {
  if (!stats.isFile()) throw new Error("Keypair path must refer to a regular file");
  if ((stats.mode & 0o077) !== 0) throw new Error("Keypair file must be accessible only to its owner (chmod 600)");
}

export function checkKeypairFile(path: string): void {
  assertPrivateFile(statSync(path));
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

if (import.meta.main) checkKeypairFile(process.argv[2]);
