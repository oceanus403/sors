# Sors

**Many outcomes. One market.**

Sors is a capital-efficient combinatorial prediction market protocol on Solana. Traders buy or sell a single price range, or a combination of adjacent or nonadjacent ranges, in one transaction. All ranges in a market share one quadratic automated market maker (AMM) and one collateral vault.

[Solana Devnet program](https://explorer.solana.com/address/3UvifWcp8kiLD2ms8sojVax28GZeYTR5xPfehmiuE6M7?cluster=devnet) · [Project preview](docs/assets/social-preview.png) · [Protocol](docs/PROTOCOL.md) · [SDK](packages/sdk/README.md)

## Why Sors?

When related thresholds and ranges trade in independent binary books, traders have to assemble positions across books, liquidity gets split, and quotes can contradict one another. For example, a higher price threshold can trade above a lower one even though it is harder to reach.

Sors prices a partition of **2–8 mutually exclusive ranges** from one state. Because exactly one range can win, the vault backs the **largest outstanding outcome liability**, not the sum of all outcomes’ liabilities. Liquidity providers fund one market rather than choosing between books for the same event.

## How it works

![Four example price ranges, followed by the exact quadratic quote, atomic trade and shared-vault solvency check.](docs/assets/market-mechanism.svg)

- **Quote and trade.** Marginal range prices are exact rationals that sum to one. A union’s marginal price is the sum of its ranges. For finite trades the program recomputes the signed-ceiling potential difference and fee, enforces the signed slippage limit, then mints or burns all selected range tokens atomically. The SDK implements the same math for quotes; it does not authorize execution.
- **Convert without changing payoff.** Split one tUSDC into one of every range token, or merge a complete set back to collateral at par. A union wrapper escrows equal quantities of the selected range tokens and issues one transferable SPL token per basket. Unwrap to retrieve the underlying tokens.
- **Verify solvency.** Before and after trades and complete-set conversions, the program checks the live vault balance against the largest tracked outcome liability. The initial LP reserve is sized to the AMM’s bounded loss. After resolution, winner reserves use the live winning mint supply; LP shares claim only their pro-rata portion of the residual.
- **Resolve after expiry.** Any signer can submit a proof against the immutable scenario root. Winning range tokens redeem at par. This verifies a committed scenario, not an observed market price.

[System architecture](docs/assets/system-architecture.svg) · [Asset conversions](docs/assets/asset-conversions.svg) · [Market lifecycle](docs/assets/market-lifecycle.svg)

## Devnet deployment

Program: `3UvifWcp8kiLD2ms8sojVax28GZeYTR5xPfehmiuE6M7` · [Deployment transaction](https://explorer.solana.com/tx/5Ap6995XaSd4trEhLFT847uBFQmcsdywLWT1atQPTyxqj6UrufvLPLDC7BFhdVzttnDkA1hgdvxMewmZDqD3HSns?cluster=devnet) · [Config initialization](https://explorer.solana.com/tx/5Swvr4aMag6PW8vdGtsyPWvyhg8evdDPV4Z7gAvr3uT1n5r3rptoc1rAGmeovxoj5zwty1TAP1odzafEmtKXB3BC?cluster=devnet)

Run the web app below to browse Devnet markets, connect a Wallet Standard wallet with Devnet SOL, and request tUSDC from the in-app faucet. The demo markets were seeded by the deployer; they do not demonstrate organic activity. Collateral is the program’s tUSDC test token, not Circle USDC. The Devnet program is upgradeable; Sors is not deployed on mainnet.

## Developer quick start

To run the web client against the existing Devnet deployment, use Node.js 24.23.0:

```sh
npm ci
npm run build --workspace @sors/sdk
npm run dev --workspace @sors/web
```

To build and test the program, use Rust 1.89.0, Agave 4.4.2, and Anchor CLI 1.2.2:

```sh
anchor build --ignore-keys
cargo test --workspace --locked
npm test
```

Build the program before running the Rust tests: LiteSVM loads `target/deploy/sors.so`. The build flag skips the local key-match check; deployment still requires the correct program key. See the [test-network scripts](scripts/README.md) for Localnet, Devnet deployment and smoke checks.

### Quote a union with the TypeScript SDK

```ts
import { PublicKey } from "@solana/web3.js";
import { connectSors, decodeSorsAccount, quoteTrade } from "@sors/sdk";

const { connection, programId } = await connectSors({ network: "devnet" });
const address = new PublicKey("C9Sztsv1TCpXn1okYcAfQPFSwqQvtPJApvs7ACkWJRtU");
const account = await connection.getAccountInfo(address);
if (!account) throw new Error("Devnet group not found");

const { state } = decodeSorsAccount("Group", address, account, programId);
const quote = quoteTrade(
  state.q.slice(0, state.n), state.l.slice(0, state.n),
  state.b, state.fee_bps, 0b011, 1_000_000n, "buy",
);
console.log(quote.cash.toString()); // tUSDC base units, including fee
```

This is a quote, not an order. Use [`SorsInstructions.buildBuy`](packages/sdk/README.md) to build the unsigned instruction with its slippage limit and let the wallet sign. The [Anchor IDL](idl/sors.json) provides the on-chain interface.

## Benchmarks and verification

| Evidence | Result | Scope |
| --- | --- | --- |
| [Synthetic research benchmark](benchmarks/research/README.md) | At equal worst-case loss budget, the initial n=8 singleton buy moving price by at most 10 percentage points was 4,571,428 vs 388,888 units (11.8×) against independent binaries. | Deterministic seed 1701; not empirical market performance. |
| [Runtime benchmark](benchmarks/runtime/localnet.json) | 108,195 CU max (7.7% of 1.4M); 1,084 bytes max (1,232-byte limit). | SBF transactions on Localnet, not a production latency measurement. |
| [Invariant and integration tests](docs/TESTING.md) | 6,540 one- and two-step transitions at n=2 and n=3; a 2,048-step randomized trace across two n=8 groups; all 21 SDK instruction builders exercised against the compiled program. | Finite test coverage, not a proof of all deployment states. |
| [Devnet smoke test](scripts/README.md) | 131 checked steps, including rejected operations, proof-based resolution, redemption and LP exit. | Devnet test collateral and deterministic scenario settlement. |

The program checks canonical accounts and authorities, bounded integer arithmetic, slippage, and solvency; failed transitions roll back atomically. Independent internal reviews left no Critical, High, or Medium findings open at final review. **No professional external audit has been performed.** Scenario proof availability is a liveness assumption: if a valid proof is withheld, there is no discretionary settlement fallback.

## Technical documentation

- [Specification](docs/SPECIFICATION.md) and [protocol mathematics](docs/PROTOCOL.md)
- [Architecture and instruction contracts](docs/ARCHITECTURE.md) and [security model](docs/SECURITY.md)
- [Testing and benchmark methodology](docs/TESTING.md), [research baselines](benchmarks/research/README.md), and [runtime reproduction](benchmarks/runtime/README.md)
- [SDK integration](packages/sdk/README.md), [web hosting](apps/web/README.md), and [test-network scripts](scripts/README.md)
- [References](docs/REFERENCES.md)
