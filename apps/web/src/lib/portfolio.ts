import { TOKEN_PROGRAM_ID, unpackAccount } from "@solana/spl-token";
import {
  allMask, decodeSorsAccount, deriveAta, getSorsIdl, maskIndices, SorsAddresses, validateWrapperMask, type LocatedGroup,
} from "@sors/sdk";
import type { Connection, PublicKey } from "@solana/web3.js";
import { Buffer } from "buffer";

type Position =
  | { kind: "atom"; group: PublicKey; index: number; winning: boolean }
  | { kind: "lp"; group: PublicKey }
  | { kind: "wrapper"; group: PublicKey; mask: number; unwrapBeforeRedeem: boolean };

export async function readPortfolio(connection: Pick<Connection, "getProgramAccounts" | "getTokenAccountsByOwner">,
  programId: PublicKey, owner: PublicKey) {
  const addresses = new SorsAddresses(programId);
  const accounts = getSorsIdl().accounts ?? [];
  function filter(name: "Group" | "Wrapper") {
    const tag = accounts.find((account) => account.name === name);
    if (!tag) throw new Error("Missing Sors account discriminator");
    return { memcmp: { offset: 0, bytes: Buffer.from(tag.discriminator).toString("base64"), encoding: "base64" as const } };
  }
  const [groupAccounts, wrapperAccounts, tokens] = await Promise.all([
    connection.getProgramAccounts(programId, { commitment: "confirmed", filters: [filter("Group")] }),
    connection.getProgramAccounts(programId, { commitment: "confirmed", filters: [filter("Wrapper")] }),
    connection.getTokenAccountsByOwner(owner, { programId: TOKEN_PROGRAM_ID }, "confirmed"),
  ]);
  const groups = new Map<string, LocatedGroup>();
  const positions = new Map<string, Position>();
  const add = (mint: PublicKey, position: Position) => positions.set(mint.toBase58(), position);
  for (const { pubkey, account } of groupAccounts) {
    const group = decodeSorsAccount("Group", pubkey, account, programId);
    groups.set(pubkey.toBase58(), group);
    add(addresses.lpMint(pubkey).address, { kind: "lp", group: pubkey });
    const { n, status, winner, atom_init_mask } = group.state;
    for (const index of maskIndices(allMask(n), n)) if (atom_init_mask & (1 << index)) {
      add(addresses.atomMint(pubkey, index).address, { kind: "atom", group: pubkey, index, winning: status === "Resolved" && winner === index });
    }
  }
  for (const { pubkey, account } of wrapperAccounts) {
    const { state } = decodeSorsAccount("Wrapper", pubkey, account, programId);
    const group = groups.get(state.group.toBase58());
    if (!state.active || !group) continue;
    validateWrapperMask(state.mask, group.state.n);
    const winner = group.state.winner;
    add(addresses.wrapperMint(state.group, state.mask).address, {
      kind: "wrapper", group: state.group, mask: state.mask,
      unwrapBeforeRedeem: group.state.status === "Resolved" && winner !== null && Boolean(state.mask & (1 << winner)),
    });
  }
  const balances = new Map<string, bigint>();
  const redeemable = new Map<string, bigint>();
  for (const { pubkey, account } of tokens.value) {
    const token = unpackAccount(pubkey, account, TOKEN_PROGRAM_ID);
    if (!token.owner.equals(owner) || !token.isInitialized || token.amount === 0n) continue;
    const mint = token.mint.toBase58();
    const position = positions.get(mint);
    if (!position) continue;
    balances.set(mint, (balances.get(mint) ?? 0n) + token.amount);
    if (position.kind === "atom" && position.winning && !token.isFrozen && pubkey.equals(deriveAta(owner, token.mint))) {
      redeemable.set(mint, token.amount);
    }
  }
  return { slot: tokens.context.slot, positions: Array.from(balances, ([mint, amount]) => {
    const position = positions.get(mint)!;
    return position.kind === "atom"
      ? { ...position, amount, mint, redeemableAmount: redeemable.get(mint) ?? 0n }
      : { ...position, amount, mint };
  }) };
}
