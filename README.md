# Sors — Coherent markets. Shared liquidity. Verifiable solvency.

Sors is a capital-efficient combinatorial prediction market protocol on Solana. Related markets share a common outcome space, enabling coherent pricing, composable outcome assets, and unified collateral management. The protocol combines convex cost-function market making with payoff-preserving asset conversion and on-chain solvency verification.

## Why group related markets?

Independent binary markets on the same terminal price can fragment liquidity and lock collateral in each book. Their prices can disagree: for example, a higher price threshold can trade above a lower one even though the higher threshold is harder to reach. Separate books rely on arbitrage to correct inconsistent quotes and do not, by themselves, let a trader convert related positions into a single equivalent claim.

Sors gives related claims one outcome space, one liquidity pool, and a shared vault. Since exactly one atomic outcome wins, the pre-resolution collateral requirement is the largest liability across atoms, not the sum of those liabilities. The vault must also start with a reserve sized to the AMM's bounded loss.

## How the market works

1. **Partition the terminal price.** A group fixes an expiry and strictly ordered strikes. With three strikes, the atomic outcomes are `S <= K0`, `K0 < S <= K1`, `K1 < S <= K2`, and `S > K2`. They are mutually exclusive and exhaustive. A threshold or range claim is a bitmask selecting the atoms that pay.
2. **Price all claims together.** The quadratic cost function is `C(q) = max_{p in simplex}(q·p - (b/2)·sum(p_i²))`. The marginal atom prices are the projection of `q/b` onto the probability simplex, represented as exact rationals whose sum is one. A mask's marginal price is the sum of its atom prices. For a nonempty proper mask, a buy adds the trade quantity to each selected entry of `q`; a sell subtracts it. The signed gross amount is `ceil(C(q_new) - C(q_old))`. The trader pays `gross + fee` on a buy and receives `-gross - fee` on a sell. In the [four-atom example](docs/PROTOCOL.md#7-normative-example), with `b = 4,000,000` and initial `q = 0`, buying 1,000,000 base units of atom 0 at 20 bps costs 344,438 (343,750 gross plus 688 fee); the reverse sale returns 343,062.
3. **Track inventory and liabilities separately.** `q[i]` tracks net AMM issuance and drives pricing; `l[i]` conservatively tracks outstanding atomic claims, including atoms in escrow. Before resolution the program checks that the vault covers `max(l)`. A complete-set split exchanges one collateral unit for one of each atom; a merge reverses it. Both change liabilities but leave `q` unchanged. A union wrapper escrows the same quantity of every atom in its mask and can be unwrapped into those atoms without creating new liability.
4. **Settle and distribute collateral.** At expiry, trading stops. Any signer can prove the terminal observation against the group's committed scenario root. Winning atoms redeem at par; a winning wrapper must first be unwrapped. LPs fund the AMM before opening and receive shares. After resolution those shares can be burned for a pro-rata portion of the vault residual after reserving collateral for all outstanding winning atoms.

## Compared with independent binary books

| | Independent fully collateralized books | A Sors market group |
|---|---|---|
| Marginal prices | Each book quotes separately; cross-book consistency depends on trading | One exact atom price vector; related quotes are sums of its entries |
| Capital and liquidity | Each book backs its own claims and sources its own liquidity | One vault and AMM for the group; only one atom pays |
| Equivalent positions | No native conversion between books | Split and merge complete sets at par; wrap and unwrap unions atomically |

See the [protocol and mathematics](docs/PROTOCOL.md) for the loss bound and solvency proof, and the [research benchmarks](benchmarks/research/README.md) for reproducible synthetic comparisons with explicitly defined independent and LMSR baselines.

## What Sors offers

- **Traders:** Trade composite range and threshold positions with exact quotes for a given market state. Convert holdings without changing their settlement payoffs by splitting or merging complete sets and wrapping or unwrapping unions of atoms.
- **Liquidity providers:** Fund one pool across all intervals in a group, with an opening reserve sized to the market maker’s bounded loss. After settlement, redeem shares for a pro-rata portion of the collateral remaining after reserving for outstanding winning claims.
- **Developers:** Quote trades and build transactions with [`@sors/sdk`](packages/sdk/README.md), use the [Anchor IDL](idl/sors.json) to integrate directly, or reproduce prices and reserve calculations with the [`sors-math` Rust crate](crates/sors-math/).

## Build and integrate

Use Rust 1.89.0, Agave 4.4.2, Anchor CLI 1.2.2, and Node.js 24.23.0. From the repository root:

```sh
anchor build --ignore-keys
cargo test --workspace --locked
npm ci && npm test
```

Build the program first: the Rust integration suite uses the SBF binary at `target/deploy/sors.so`. The local test build uses `--ignore-keys` to skip the deployment-key match check; a deployment requires the correct program key.

The [`@sors/sdk` integration guide](packages/sdk/README.md) covers the TypeScript workspace package. After `npm ci`, run `npm run build` to generate the SDK's `dist` entry point. The SDK exposes `projectPrices` and `quoteTrade` for exact quotes, `SorsAddresses` and `deriveGroup` for address derivation, and `SorsInstructions` for instruction builders. Clients quote and construct transactions; the on-chain program enforces execution. Use the [committed Anchor IDL](idl/sors.json) to encode instructions and decode accounts.

The [test-network scripts guide](scripts/README.md) explains how to run the [local validator end-to-end test](tests/e2e/run). The [runtime benchmark guide](benchmarks/runtime/README.md) explains how to reproduce the [recorded localnet measurements](benchmarks/runtime/localnet.json).

## Documentation

- [Specification](docs/SPECIFICATION.md)
- [Protocol and mathematics](docs/PROTOCOL.md)
- [Architecture and interfaces](docs/ARCHITECTURE.md)
- [Security model](docs/SECURITY.md)
- [Testing and benchmarks](docs/TESTING.md)
- [References](docs/REFERENCES.md)

## Deployment

Sors is deployed on Solana Devnet under the upgradeable loader at `3UvifWcp8kiLD2ms8sojVax28GZeYTR5xPfehmiuE6M7` ([deployment](https://explorer.solana.com/tx/5Ap6995XaSd4trEhLFT847uBFQmcsdywLWT1atQPTyxqj6UrufvLPLDC7BFhdVzttnDkA1hgdvxMewmZDqD3HSns?cluster=devnet), [config initialization](https://explorer.solana.com/tx/5Swvr4aMag6PW8vdGtsyPWvyhg8evdDPV4Z7gAvr3uT1n5r3rptoc1rAGmeovxoj5zwty1TAP1odzafEmtKXB3BC?cluster=devnet)). Localnet is supported for development.

The program's faucet issues a Sors-controlled six-decimal test token, displayed as `tUSDC`, with a per-request limit. It is not Circle USDC and has no monetary value. Settlement uses deterministic committed scenarios, not an external price oracle. See the [scripts guide](scripts/README.md) for the [Devnet deploy](scripts/devnet/deploy) and [smoke test](scripts/devnet/smoke). A Devnet smoke run exercised resolution, redemption and LP exit for groups with four and eight atoms.
