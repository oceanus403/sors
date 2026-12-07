import { sha256 } from "@noble/hashes/sha256";
import { TOKEN_PROGRAM_ID, unpackAccount, unpackMint } from "@solana/spl-token";
import {
  allMask, buildCreateUserAta, buildScenarioProof, buildTransaction, decodeSorsAccount, deriveAta, getSorsIdl, maskIndices,
  maximumLiability, projectPrices, quoteLpExit, quoteTrade, reserveBound, scenarioLeaf,
  scenarioRootFromProof, SorsInstructions, tradeSlippageLimit,
} from "@sors/sdk";
import type { LocatedGroup } from "@sors/sdk";
import { PACKET_DATA_SIZE, SYSVAR_CLOCK_PUBKEY, SystemProgram } from "@solana/web3.js";
import type { PublicKey } from "@solana/web3.js";
import type { AccountInfo, TransactionInstruction } from "@solana/web3.js";
import { Buffer } from "buffer";
import { decodeError, DisplayError, GroupUnavailable } from "./lib/errors.ts";
import { reviewCreateMarket } from "./lib/create-market.ts";
import { batchAccountReads } from "./lib/account-reads.ts";
import type { GroupSummary, Protocol, ProtocolFactory, ScenarioCommitment } from "./protocol";
import { canonicalHex32, hex32, integer } from "./units.ts";

const idl = getSorsIdl();
const groupAccount = idl.accounts?.find(({ name }) => name === "Group");
if (!groupAccount) throw new Error("The Sors IDL has no Group account.");
const groupDiscriminator = Buffer.from(groupAccount.discriminator);
const groupFilter = groupDiscriminator.toString("base64");
const sizingBlock = { blockhash: SystemProgram.programId.toBase58(), lastValidBlockHeight: 0 };

function fitsTransaction(wallet: PublicKey, instructions: TransactionInstruction[]): boolean {
  const message = buildTransaction(wallet, sizingBlock, instructions).compileMessage();
  const signers = message.header.numRequiredSignatures;
  const signatureCountBytes = signers < 128 ? 1 : 2;
  return message.serialize().length + signatureCountBytes + 64 * signers <= PACKET_DATA_SIZE;
}

function summary({ address, state }: LocatedGroup): GroupSummary {
  return {
    address,
    label: new TextDecoder().decode(Uint8Array.from(state.asset_label.slice(0, state.asset_label_len))),
    creator: state.creator,
    status: state.status,
    expiry: state.expiry,
    strikes: state.strikes.slice(0, state.n - 1),
  };
}

function groupPrices({ n, q, b }: LocatedGroup["state"]) {
  const { numerators, denominator } = projectPrices(q.slice(0, n), b);
  return numerators.slice(0, n).map((numerator) => ({ numerator, denominator }));
}

function uninitializedAccount(info: AccountInfo<Buffer> | null): boolean {
  return info === null || (info.owner.equals(SystemProgram.programId) && info.data.length === 0);
}

function balance(address: PublicKey, info: AccountInfo<Buffer> | null, mint: PublicKey, owner: PublicKey, optional = false): bigint {
  if (optional && uninitializedAccount(info)) return 0n;
  const token = unpackAccount(address, info, TOKEN_PROGRAM_ID);
  if (!token.mint.equals(mint) || !token.owner.equals(owner)) throw new DisplayError("Unexpected token account mint or owner.");
  return token.amount;
}

function supply(address: PublicKey, info: AccountInfo<Buffer> | null, authority: PublicKey): bigint {
  const mint = unpackMint(address, info, TOKEN_PROGRAM_ID);
  if (!mint.mintAuthority?.equals(authority) || mint.freezeAuthority || mint.decimals !== 6) {
    throw new DisplayError("Unexpected mint authority or decimals.");
  }
  return mint.supply;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function scenarioObservation(value: unknown) {
  const item = record(value);
  if (typeof item?.price !== "string" || typeof item.nonce !== "string") throw new DisplayError("Malformed scenario observation.");
  return { price: integer(item.price, "Terminal price"), nonce: hex32(item.nonce) };
}

function proofFor(group: ScenarioCommitment, source: unknown) {
  const fixture = record(source);
  if (fixture && "leaf_derivation" in fixture) {
    if (fixture.version !== 1 || fixture.group !== group.address.toBase58() || fixture.expiry !== group.expiry.toString() ||
      fixture.depth !== group.depth || canonicalHex32(fixture.root) !== group.root) {
      throw new DisplayError("The fixture has no proof matching this group's address, expiry and commitment.");
    }
    const rule = record(fixture.leaf_derivation);
    if (rule?.price !== "index_except_canonical" || rule.nonce !== "sha256_index_le_u32" ||
      typeof rule.canonical_price !== "string" || typeof rule.canonical_index !== "number" ||
      !Number.isInteger(rule.canonical_index) || rule.canonical_index < 0 || rule.canonical_index >= 2 ** group.depth ||
      !Array.isArray(fixture.proofs)) throw new DisplayError("Malformed scenario leaf derivation.");
    const matching = fixture.proofs.map(record).filter((proof) => proof?.leaf_index === group.leafIndex);
    if (matching.length !== 1) throw new DisplayError("The fixture must contain one proof for this group's leaf.");
    const canonicalPrice = integer(rule.canonical_price, "Canonical price");
    const index = Buffer.alloc(4);
    index.writeUInt32LE(group.leafIndex);
    const nonce = Buffer.from(sha256(index)).toString("hex");
    return proofFor(group, {
      group: fixture.group, expiry: fixture.expiry, depth: fixture.depth, root: fixture.root,
      leaf_index: group.leafIndex, siblings: matching[0]?.siblings,
      price: (group.leafIndex === rule.canonical_index ? canonicalPrice : BigInt(group.leafIndex)).toString(), nonce,
    });
  }
  const matches = (entry: unknown): entry is Record<string, unknown> => {
    const item = record(entry);
    if (item?.group !== group.address.toBase58() || item.expiry !== group.expiry.toString()) return false;
    return typeof item.leaf_index === "string"
      ? item.leaf_index === group.leafIndex.toString() && canonicalHex32(record(item.expect)?.root) === group.root
      : item.leaf_index === group.leafIndex && item.depth === group.depth && canonicalHex32(item.root) === group.root;
  };
  const proof = fixture?.version === 1 && Array.isArray(fixture.cases) ? fixture.cases.find(matches) : matches(fixture) ? fixture : null;
  if (!proof) throw new DisplayError("The fixture has no proof matching this group's address, expiry and commitment.");
  const expected = typeof proof.leaf_index === "string" ? record(proof.expect) : null;
  const path = expected ? expected.siblings : proof.siblings;
  if (!Array.isArray(path) || path.length !== group.depth) throw new DisplayError("Malformed scenario proof JSON.");
  const siblings = path.map((item: unknown) => {
    if (typeof item !== "string") throw new DisplayError("Invalid scenario sibling.");
    return hex32(item);
  });
  let observation;
  if (expected) {
    if (!Array.isArray(proof.observations) || proof.observations.length !== 2 ** group.depth) {
      throw new DisplayError("Malformed scenario observations.");
    }
    const observations = proof.observations.map(scenarioObservation);
    const computed = buildScenarioProof(group.address, group.expiry, observations, group.leafIndex);
    observation = observations[group.leafIndex];
    const leaf = scenarioLeaf(group.address, group.leafIndex, group.expiry, observation);
    if (expected.leaf !== Buffer.from(leaf).toString("hex") ||
      computed.siblings.some((sibling, i) => !Buffer.from(sibling).equals(siblings[i]))) {
      throw new DisplayError("Scenario observations do not match the fixture proof.");
    }
  } else {
    observation = scenarioObservation(proof);
  }
  const root = scenarioRootFromProof(group.address, group.leafIndex, group.expiry, observation, siblings);
  if (Buffer.from(root).toString("hex") !== group.root) throw new DisplayError("Scenario proof does not match the stored commitment.");
  return { observation, siblings };
}

export const connectProtocol: ProtocolFactory = (connection, configuredProgram, batchReads) => {
  const instructions = new SorsInstructions(configuredProgram);
  const { addresses, programId } = instructions;
  const commitment = "confirmed";
  const collateralMint = addresses.testMint().address;
  const readAccounts = batchReads ? batchAccountReads(connection)
    : (keys: PublicKey[]) => connection.getMultipleAccountsInfo(keys, commitment);
  const readAccount = batchReads ? async (key: PublicKey) => (await readAccounts([key]))[0]
    : (key: PublicKey) => connection.getAccountInfo(key, commitment);
  async function listLocatedGroups() {
    const accounts = await connection.getProgramAccounts(programId, {
      commitment, filters: [{ memcmp: { offset: 0, bytes: groupFilter, encoding: "base64" } }],
    });
    return accounts.map(({ pubkey, account }) => decodeSorsAccount("Group", pubkey, account, programId));
  }
  function winningMint({ address, state }: LocatedGroup) {
    return state.status === "Resolved" && state.winner !== null ? addresses.atomMint(address, state.winner).address : null;
  }
  const protocol: Protocol = {
    async clock() {
      const account = await readAccount(SYSVAR_CLOCK_PUBKEY);
      if (!account) throw new DisplayError("Cluster clock is unavailable.");
      return account.data.readBigInt64LE(32);
    },
    async hasConfig() {
      const key = addresses.config().address;
      const account = await readAccount(key);
      if (!account || uninitializedAccount(account)) return false;
      decodeSorsAccount("Config", key, account, programId);
      return true;
    },
    async listAnalyticsMarkets() {
      const groups = (await listLocatedGroups()).map((group) => ({
        ...group, vault: addresses.vault(group.address), winner: winningMint(group),
      }));
      const keys = groups.flatMap(({ vault, winner }) => winner ? [vault, winner] : [vault]);
      const accounts: (AccountInfo<Buffer> | null)[] = [];
      for (let i = 0; i < keys.length; i += 100) {
        accounts.push(...await readAccounts(keys.slice(i, i + 100)));
      }
      let index = 0;
      return groups.map(({ address, state, vault, winner }) => ({
        status: state.status, expiry: state.expiry, l: state.l.slice(0, state.n),
        vault: balance(vault, accounts[index++] ?? null, collateralMint, address),
        winningSupply: winner ? supply(winner, accounts[index++] ?? null, address) : 0n,
      }));
    },
    async getGroup(address, wallet) {
      const account = await readAccount(address);
      if (!account) throw new GroupUnavailable("Group is not available on this cluster.");
      if (account.executable || !account.owner.equals(programId) ||
        !account.data.subarray(0, groupDiscriminator.length).equals(groupDiscriminator)) {
        throw new GroupUnavailable("This address is not a market on this cluster.");
      }
      const source = decodeSorsAccount("Group", address, account, programId);
      const group = summary(source);
      const { n, b, q, l, winner, fee_bps, root, depth, leaf_index, atom_init_mask, terminal_price } = source.state;
      const vaultKey = addresses.vault(address);
      const lpMint = addresses.lpMint(address).address;
      const winning = winningMint(source);
      const collateralAta = wallet ? deriveAta(wallet, collateralMint) : null;
      const lpAta = wallet ? deriveAta(wallet, lpMint) : null;
      const atoms = maskIndices(atom_init_mask, n).map((index) => ({ index, mint: addresses.atomMint(address, index).address }));
      const keys = [vaultKey, lpMint, ...(winning ? [winning] : []), ...(wallet ? [
        collateralAta!, lpAta!, ...atoms.map(({ mint }) => deriveAta(wallet, mint)),
      ] : [])];
      const [vaultInfo, lpInfo, ...rest] = await readAccounts(keys);
      const vault = balance(vaultKey, vaultInfo, collateralMint, address);
      const winningSupply = winning ? supply(winning, rest.shift()!, address) : 0n;
      const liability = group.status === "Resolved" ? winningSupply : maximumLiability(l.slice(0, n));
      const inventory = wallet && collateralAta && lpAta ? (() => {
        const [collateralInfo, sharesInfo, ...ataInfo] = rest;
        const atomBalances = Array<bigint | null>(n).fill(null);
        atoms.forEach(({ index, mint }, i) => { atomBalances[index] = balance(deriveAta(wallet, mint), ataInfo[i], mint, wallet, true); });
        return {
          collateral: balance(collateralAta, collateralInfo, collateralMint, wallet, true),
          shares: balance(lpAta, sharesInfo, lpMint, wallet, true),
          atoms: atomBalances,
        };
      })() : null;
      return {
        ...group, source, b, feeBps: BigInt(fee_bps), root: Buffer.from(root).toString("hex"), depth, leafIndex: leaf_index,
        q: q.slice(0, n), l: l.slice(0, n), initialized: atom_init_mask, vault, liability, free: vault - liability,
        reserve: reserveBound(b, n), lpSupply: supply(lpMint, lpInfo, address), winningSupply, winner, price: terminal_price,
        prices: groupPrices(source.state),
        inventory,
      };
    },
    async getWrapper(group, mask, wallet) {
      const key = addresses.wrapper(group.address, mask).address;
      const account = await readAccount(key);
      if (!account || uninitializedAccount(account)) return null;
      const { state } = decodeSorsAccount("Wrapper", key, account, programId);
      const mint = addresses.wrapperMint(group.address, mask).address;
      const ata = wallet ? deriveAta(wallet, mint) : null;
      return {
        initialized: state.escrow_init_mask, active: state.active,
        balance: ata && wallet ? balance(ata, await readAccount(ata), mint, wallet, true) : null,
      };
    },
    async getCollateral(wallet) {
      const ata = deriveAta(wallet, collateralMint);
      return balance(ata, await readAccount(ata), collateralMint, wallet, true);
    },
    async groupAddress(wallet, id) { return addresses.group(wallet, id).address; },
    async hasGroup(address) {
      const account = await readAccount(address);
      if (!account || uninitializedAccount(account)) return false;
      decodeSorsAccount("Group", address, account, programId);
      return true;
    },
    quote(group, side, mask, amount, slippage) {
      const quote = quoteTrade(group.q, group.l, group.b, group.source.state.fee_bps, mask, amount, side);
      const projection = projectPrices(group.q, group.b);
      const grossMagnitude = side === "sell" ? -quote.gross : quote.gross;
      const delta = grossMagnitude * projection.denominator - projection.maskNumerator(mask) * amount;
      return {
        gross: quote.gross, fee: quote.fee, cash: quote.cash, limit: tradeSlippageLimit(quote, Number(slippage)),
        average: { numerator: grossMagnitude, denominator: amount },
        impact: { numerator: side === "buy" ? delta : -delta, denominator: amount * projection.denominator },
      };
    },
    lpEstimate(group, shares) {
      if (group.lpSupply === 0n) throw new DisplayError("No liquidity shares remain.");
      return quoteLpExit(group.vault, group.winningSupply, group.lpSupply, shares);
    },
    maskPrice(group, mask) {
      const prices = projectPrices(group.q, group.b);
      return { numerator: prices.maskNumerator(mask), denominator: prices.denominator };
    },
    inspectProof(group, fixture) {
      const { observation, siblings } = proofFor(group, fixture);
      return { price: observation.price, siblings: siblings.map((sibling) => Buffer.from(sibling).toString("hex")) };
    },
    async build({ wallet, group, wrapperMask, action }) {
      const mints: PublicKey[] = [];
      let ix: TransactionInstruction;
      if (import.meta.env && import.meta.env.VITE_TEST_LOCALNET === "1" && action.kind === "initializeConfig") {
        ix = instructions.buildInitializeConfig(wallet);
      }
      else if (action.kind === "initializeGroup") {
        const { params: { id, label, expiry, strikes, b, feeBps, root, depth, leafIndex } } =
          await reviewCreateMarket(protocol, wallet, action.params, await protocol.clock(), action.scenario);
        ix = instructions.buildInitializeGroup(wallet, {
          group_id: id, asset_label: label, expiry, strikes, b, fee_bps: Number(feeBps), root, depth, leaf_index: leafIndex,
        });
      } else if (action.kind === "faucet") {
        mints.push(collateralMint);
        ix = instructions.buildFaucet(wallet, action.amount);
      } else {
        if (!group) throw new DisplayError("Select a group first.");
        const { source, address } = group;
        const mask = wrapperMask ?? 0;
        const atomMints = (selected: number) => maskIndices(selected, source.state.n).map((i) => addresses.atomMint(address, i).address);
        const wrapperMint = () => addresses.wrapperMint(address, mask).address;
        switch (action.kind) {
          case "initializeConfig": throw new DisplayError("Deployment initialization is unavailable.");
          case "initializeAtom": ix = instructions.buildInitializeAtom(source, wallet, action.index); break;
          case "lpDeposit":
            mints.push(addresses.lpMint(address).address);
            ix = instructions.buildLpDeposit(address, wallet, action.amount); break;
          case "lpWithdrawFunding":
            mints.push(collateralMint);
            ix = instructions.buildLpWithdrawFunding(address, wallet, action.shares, action.minimum); break;
          case "openGroup": ix = instructions.buildOpenGroup(address, wallet); break;
          case "cancelGroup": ix = instructions.buildCancelGroup(address, wallet); break;
          case "split":
            mints.push(...atomMints(allMask(source.state.n)));
            ix = instructions.buildSplit(source, wallet, action.amount); break;
          case "merge":
            mints.push(collateralMint);
            ix = instructions.buildMerge(source, wallet, action.amount); break;
          case "buy":
            mints.push(...atomMints(action.mask));
            ix = instructions.buildBuy(source, wallet, action.mask, action.amount, Number(action.slippage)); break;
          case "sell":
            mints.push(collateralMint);
            ix = instructions.buildSell(source, wallet, action.mask, action.amount, Number(action.slippage)); break;
          case "initializeWrapper": ix = instructions.buildInitializeWrapper(source, wallet, mask); break;
          case "initializeWrapperEscrow": ix = instructions.buildInitializeWrapperEscrow(source, wallet, mask, action.index); break;
          case "activateWrapper": ix = instructions.buildActivateWrapper(source, wallet, mask); break;
          case "wrap":
            mints.push(wrapperMint());
            ix = instructions.buildWrap(source, wallet, mask, action.amount); break;
          case "unwrap":
            mints.push(...atomMints(mask));
            ix = instructions.buildUnwrap(source, wallet, mask, action.amount); break;
          case "freeze": ix = instructions.buildFreeze(address, wallet); break;
          case "resolve": {
            const proof = proofFor(group, action.fixture);
            ix = instructions.buildResolve(source, wallet, proof.observation, proof.siblings);
            break;
          }
          case "redeem":
            mints.push(collateralMint);
            ix = instructions.buildRedeem(source, wallet, action.amount); break;
          case "lpExit":
            mints.push(collateralMint);
            ix = instructions.buildLpExit(source, wallet, action.shares, action.minimum); break;
        }
      }
      const accounts = mints.length ? await connection.getMultipleAccountsInfo(mints.map((mint) => deriveAta(wallet, mint)), commitment) : [];
      const setup = mints.flatMap((mint, i) => uninitializedAccount(accounts[i]) ? [buildCreateUserAta(wallet, wallet, mint)] : []);
      const combined = [...setup, ix];
      if (!setup.length || fitsTransaction(wallet, combined)) return { instructions: combined };
      if (action.kind === "split" || action.kind === "buy") {
        throw new DisplayError("Token-account setup and this action must fit in one transaction.");
      }
      return { setup, instructions: [ix] };
    },
    error: (cause, logs) => decodeError(programId, cause, logs),
  };
  return protocol;
};
