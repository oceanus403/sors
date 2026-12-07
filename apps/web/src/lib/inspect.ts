import { allMask, decodeSorsAccount, maskIndices, projectPrices, SorsAddresses, type LocatedGroup } from "@sors/sdk";
import type { Connection, PublicKey } from "@solana/web3.js";

export function inspectMarket(group: LocatedGroup, programId: PublicKey) {
  const addresses = new SorsAddresses(programId);
  const { address, state } = group;
  return {
    programId, group: address, creator: state.creator,
    config: addresses.config().address, vault: addresses.vault(address),
    collateralMint: addresses.testMint().address, lpMint: addresses.lpMint(address).address,
    atoms: maskIndices(allMask(state.n), state.n).map((index) => ({
      index, mint: addresses.atomMint(address, index).address, initialized: Boolean(state.atom_init_mask & (1 << index)),
    })),
    commitment: { root: Uint8Array.from(state.root), depth: state.depth, leafIndex: state.leaf_index, expiry: state.expiry },
    projection: state.status === "Funding" || state.status === "Open" || state.status === "Frozen"
      ? projectPrices(state.q.slice(0, state.n), state.b) : null,
  };
}

export async function readInspectMarket(connection: Pick<Connection, "getAccountInfoAndContext">, address: PublicKey, programId: PublicKey) {
  const { context, value } = await connection.getAccountInfoAndContext(address, "confirmed");
  return value ? { ...inspectMarket(decodeSorsAccount("Group", address, value, programId), programId), slot: context.slot } : null;
}
