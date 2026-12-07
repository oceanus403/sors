import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import type { AccountMeta } from "@solana/web3.js";
import { Buffer } from "buffer";
import { SorsAddresses, deriveAta } from "./addresses.ts";
import type { LocatedGroup } from "./accounts.ts";
import { coder, encodeArgs, SORS_PROGRAM_ID } from "./bindings.ts";
import type { InstructionArgs, InstructionName, InstructionOf } from "./bindings.ts";
import { idl } from "./generated-idl.ts";
import { inRange, U64_MAX, uint } from "./integers.ts";
import {
  allMask, maskIndices, MAX_FEE_BPS, MAX_QUANTITY, quoteTrade, reserveBound,
  validateStrikes, validateWrapperMask, winnerIndex,
} from "./math.ts";
import type { Side, TradeQuote } from "./math.ts";
import { MAX_PROOF_DEPTH, scenarioRootFromProof } from "./scenario.ts";
import type { ScenarioObservation } from "./scenario.ts";

type InstructionAccounts<Name extends InstructionName> = {
  readonly [A in InstructionOf<Name>["accounts"][number] as A["name"]]:
    A extends { optional: true } ? PublicKey | null : PublicKey;
};

export type GroupShape = { readonly address: PublicKey; readonly state: { readonly n: number } };
export type InitializeGroupArgs = InstructionArgs<"initialize_group">;

function meta(pubkey: PublicKey, isWritable: boolean): AccountMeta {
  return { pubkey, isWritable, isSigner: false };
}

function quantity(amount: bigint, max = MAX_QUANTITY): bigint {
  if (!inRange(amount, 1n, max)) throw new RangeError("amount");
  return amount;
}

export function tradeSlippageLimit(quote: Pick<TradeQuote, "side" | "cash">, slippageBps = 0): bigint {
  const bps = BigInt(uint(slippageBps, 10_000, "slippageBps"));
  if (!inRange(quote.cash, 1n, U64_MAX)) throw new RangeError("cash");
  const delta = quote.cash * bps / 10_000n;
  const limit = quote.side === "buy" ? quote.cash + delta : quote.cash - delta;
  if (!inRange(limit, 1n, U64_MAX)) throw new RangeError("slippage limit");
  return limit;
}

export class SorsInstructions {
  readonly programId: PublicKey;
  readonly addresses: SorsAddresses;

  constructor(programId: PublicKey = SORS_PROGRAM_ID) {
    this.programId = programId;
    this.addresses = new SorsAddresses(programId);
  }

  #build<Name extends InstructionName>(
    name: Name, accounts: InstructionAccounts<NoInfer<Name>>, args: InstructionArgs<NoInfer<Name>>,
    remaining: readonly AccountMeta[] = [],
  ): TransactionInstruction {
    const spec = idl.instructions.find(i => i.name === name) as InstructionOf<Name>;
    const lookup: Readonly<Record<string, PublicKey | null>> = accounts;
    const keys = spec.accounts.map((account): AccountMeta => {
      const key = lookup[account.name];
      if (key === null && "optional" in account && account.optional) return meta(this.programId, false);
      if (!key) throw new Error(`Missing ${account.name}`);
      if ("address" in account && account.address !== key.toBase58()) throw new Error(`Invalid ${account.name}`);
      return { pubkey: key, isWritable: "writable" in account, isSigner: "signer" in account };
    });
    const named = new Set(keys.map(key => key.pubkey.toBase58()));
    if (named.size !== keys.length) throw new Error("Duplicate named account");
    for (const account of remaining) {
      const key = account.pubkey.toBase58();
      if (named.has(key)) throw new Error("Duplicate remaining account");
      named.add(key);
      keys.push(account);
    }
    return new TransactionInstruction({
      programId: this.programId,
      keys,
      data: coder.instruction.encode(name, encodeArgs(spec, args)),
    });
  }

  #config() {
    return { config: this.addresses.config().address, test_mint: this.addresses.testMint().address };
  }

  #collateral(group: PublicKey, user: PublicKey) {
    const { config, test_mint } = this.#config();
    return {
      user, group, config,
      vault: this.addresses.vault(group),
      user_collateral: deriveAta(user, test_mint), token_program: TOKEN_PROGRAM_ID,
    };
  }

  #lp(group: PublicKey, user: PublicKey) {
    const lp_mint = this.addresses.lpMint(group).address;
    return { ...this.#collateral(group, user), lp_mint, user_lp: deriveAta(user, lp_mint) };
  }

  #tradeLegs(group: GroupShape, user: PublicKey, mask: number) {
    return maskIndices(mask, group.state.n).flatMap(index => {
      const mint = this.addresses.atomMint(group.address, index).address;
      return [meta(mint, true), meta(deriveAta(user, mint), true)];
    });
  }

  #wrapper(group: GroupShape, mask: number) {
    validateWrapperMask(mask, group.state.n);
    return { group: group.address, wrapper: this.addresses.wrapper(group.address, mask).address };
  }

  #wrapperLegs(group: GroupShape, mask: number, user?: PublicKey) {
    return maskIndices(mask, group.state.n).flatMap(index => {
      const mint = this.addresses.atomMint(group.address, index).address;
      return [
        meta(mint, false),
        ...(user ? [meta(deriveAta(user, mint), true)] : []),
        meta(this.addresses.escrow(group.address, mask, index), user !== undefined),
      ];
    });
  }

  #winningMint(group: LocatedGroup) {
    const { state } = group;
    if (state.status !== "Resolved" || state.winner === null) throw new Error("Group is not resolved");
    return this.addresses.atomMint(group.address, uint(state.winner, state.n - 1, "winner")).address;
  }

  buildInitializeConfig(payer: PublicKey): TransactionInstruction {
    return this.#build("initialize_config", {
      payer, ...this.#config(), token_program: TOKEN_PROGRAM_ID, system_program: SystemProgram.programId,
    }, {});
  }

  buildFaucet(user: PublicKey, amount: bigint): TransactionInstruction {
    const config = this.#config();
    return this.#build("faucet", {
      user, ...config, user_collateral: deriveAta(user, config.test_mint), token_program: TOKEN_PROGRAM_ID,
    }, { amount: quantity(amount, 1_000_000_000n) });
  }

  buildInitializeGroup(creator: PublicKey, args: InitializeGroupArgs): TransactionInstruction {
    validateStrikes(args.strikes);
    reserveBound(args.b, args.strikes.length + 1);
    uint(args.fee_bps, MAX_FEE_BPS, "fee_bps");
    uint(args.depth, MAX_PROOF_DEPTH, "depth");
    uint(args.leaf_index, (1 << args.depth) - 1, "leaf_index");
    if (!/^[\x00-\x7f]{1,12}$/.test(args.asset_label)) throw new RangeError("asset_label");
    const group = this.addresses.group(creator, args.group_id).address;
    return this.#build("initialize_group", {
      creator, ...this.#config(), group, vault: this.addresses.vault(group),
      lp_mint: this.addresses.lpMint(group).address, token_program: TOKEN_PROGRAM_ID,
      associated_token_program: ASSOCIATED_TOKEN_PROGRAM_ID, system_program: SystemProgram.programId,
    }, args);
  }

  buildInitializeAtom(group: GroupShape, creator: PublicKey, index: number): TransactionInstruction {
    uint(index, group.state.n - 1, "index");
    return this.#build("initialize_atom", {
      creator, group: group.address, atom_mint: this.addresses.atomMint(group.address, index).address,
      token_program: TOKEN_PROGRAM_ID, system_program: SystemProgram.programId,
    }, { index });
  }

  buildLpDeposit(group: PublicKey, user: PublicKey, amount: bigint): TransactionInstruction {
    return this.#build("lp_deposit", this.#lp(group, user), { amount: quantity(amount) });
  }

  buildLpWithdrawFunding(group: PublicKey, user: PublicKey, shares: bigint, minReceipt = shares): TransactionInstruction {
    return this.#build("lp_withdraw_funding", this.#lp(group, user), { shares: quantity(shares), min_receipt: minReceipt });
  }

  buildOpenGroup(group: PublicKey, creator: PublicKey): TransactionInstruction {
    return this.#build("open_group", {
      creator, group, config: this.#config().config, vault: this.addresses.vault(group),
      lp_mint: this.addresses.lpMint(group).address,
    }, {});
  }

  buildCancelGroup(group: PublicKey, signer: PublicKey): TransactionInstruction {
    return this.#build("cancel_group", { group, signer }, {});
  }

  buildSplit(group: GroupShape, user: PublicKey, amount: bigint): TransactionInstruction {
    return this.#build("split", this.#collateral(group.address, user), { amount: quantity(amount) },
      this.#tradeLegs(group, user, allMask(group.state.n)));
  }

  buildMerge(group: GroupShape, user: PublicKey, amount: bigint): TransactionInstruction {
    return this.#build("merge", this.#collateral(group.address, user), { amount: quantity(amount) },
      this.#tradeLegs(group, user, allMask(group.state.n)));
  }

  #quote(group: LocatedGroup, mask: number, amount: bigint, side: Side) {
    const { q, l, n, b, fee_bps } = group.state;
    allMask(n);
    return quoteTrade(q.slice(0, n), l.slice(0, n), b, fee_bps, mask, amount, side);
  }

  buildBuy(group: LocatedGroup, user: PublicKey, mask: number, amount: bigint, slippageBps = 0): TransactionInstruction {
    const max_payment = tradeSlippageLimit(this.#quote(group, mask, amount, "buy"), slippageBps);
    return this.#build("buy", this.#collateral(group.address, user), { mask, amount, max_payment },
      this.#tradeLegs(group, user, mask));
  }

  buildSell(group: LocatedGroup, user: PublicKey, mask: number, amount: bigint, slippageBps = 0): TransactionInstruction {
    const min_receipt = tradeSlippageLimit(this.#quote(group, mask, amount, "sell"), slippageBps);
    return this.#build("sell", this.#collateral(group.address, user), { mask, amount, min_receipt },
      this.#tradeLegs(group, user, mask));
  }

  buildInitializeWrapper(group: GroupShape, payer: PublicKey, mask: number): TransactionInstruction {
    return this.#build("initialize_wrapper", {
      payer, ...this.#wrapper(group, mask), wrapper_mint: this.addresses.wrapperMint(group.address, mask).address,
      token_program: TOKEN_PROGRAM_ID, system_program: SystemProgram.programId,
    }, { mask });
  }

  buildInitializeWrapperEscrow(group: GroupShape, payer: PublicKey, mask: number, index: number): TransactionInstruction {
    const wrapper = this.#wrapper(group, mask);
    if (!maskIndices(mask, group.state.n).includes(index)) throw new RangeError("index is not in mask");
    return this.#build("initialize_wrapper_escrow", {
      payer, ...wrapper, atom_mint: this.addresses.atomMint(group.address, index).address,
      escrow: this.addresses.escrow(group.address, mask, index),
      token_program: TOKEN_PROGRAM_ID, associated_token_program: ASSOCIATED_TOKEN_PROGRAM_ID,
      system_program: SystemProgram.programId,
    }, { index });
  }

  buildActivateWrapper(group: GroupShape, signer: PublicKey, mask: number): TransactionInstruction {
    return this.#build("activate_wrapper", { signer, ...this.#wrapper(group, mask) }, {},
      this.#wrapperLegs(group, mask));
  }

  #wrapAccounts(group: GroupShape, user: PublicKey, mask: number) {
    const wrapper_mint = this.addresses.wrapperMint(group.address, mask).address;
    return { user, ...this.#wrapper(group, mask), wrapper_mint,
      user_wrapper: deriveAta(user, wrapper_mint), token_program: TOKEN_PROGRAM_ID };
  }

  buildWrap(group: GroupShape, user: PublicKey, mask: number, amount: bigint): TransactionInstruction {
    return this.#build("wrap", this.#wrapAccounts(group, user, mask), { amount: quantity(amount) },
      this.#wrapperLegs(group, mask, user));
  }

  buildUnwrap(group: GroupShape, user: PublicKey, mask: number, amount: bigint): TransactionInstruction {
    return this.#build("unwrap", this.#wrapAccounts(group, user, mask), { amount: quantity(amount) },
      this.#wrapperLegs(group, mask, user));
  }

  buildFreeze(group: PublicKey, signer: PublicKey): TransactionInstruction {
    return this.#build("freeze", { group, signer }, {});
  }

  buildResolve(
    group: LocatedGroup, signer: PublicKey, observation: ScenarioObservation, siblings: readonly Uint8Array[],
  ): TransactionInstruction {
    const { depth, leaf_index, root, expiry, strikes, n } = group.state;
    if (siblings.length !== depth ||
        !Buffer.from(scenarioRootFromProof(group.address, leaf_index, expiry, observation, siblings)).equals(Buffer.from(root))) {
      throw new Error("InvalidProof");
    }
    const winner = winnerIndex(strikes.slice(0, n - 1), observation.price);
    return this.#build("resolve", {
      signer, group: group.address, config: this.#config().config, vault: this.addresses.vault(group.address),
      winning_mint: this.addresses.atomMint(group.address, winner).address,
    }, { ...observation, siblings });
  }

  buildRedeem(group: LocatedGroup, user: PublicKey, amount: bigint): TransactionInstruction {
    const winning_mint = this.#winningMint(group);
    return this.#build("redeem", {
      ...this.#collateral(group.address, user), winning_mint, user_claim: deriveAta(user, winning_mint),
    }, { amount: quantity(amount) });
  }

  buildLpExit(group: LocatedGroup, user: PublicKey, shares: bigint, minReceipt: bigint): TransactionInstruction {
    const winning_mint = group.state.status === "Canceled" ? null : this.#winningMint(group);
    return this.#build("lp_exit", { ...this.#lp(group.address, user), winning_mint },
      { shares: quantity(shares), min_receipt: minReceipt });
  }
}
