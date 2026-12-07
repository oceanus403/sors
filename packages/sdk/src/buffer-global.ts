import { Buffer } from "buffer";

// Anchor's Borsh encoder and SPL Token's ATA builder read Buffer from the global scope.
globalThis.Buffer ??= Buffer;
