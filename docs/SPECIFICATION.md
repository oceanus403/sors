# Product specification

## 1. Purpose and scope

Sors is a Solana protocol for capital-efficient combinatorial prediction markets. A market group is a finite partition of a single terminal integer price at a fixed expiry. Traders buy or sell claims on individual outcomes or unions of outcomes. Liquidity providers fund a common quadratic market maker and receive transferable shares of the residual collateral. The same program enforces pricing, issuance, collateral and redemption.

Separate binary books can fragment liquidity, lock backing per market, and quote inconsistent prices for related claims. A Sors group derives every marginal quote from one exact price vector and prices finite trades with one deterministic cost function. The group shares liquidity and collateral across its outcomes, provides atomic payoff-preserving conversions, and enforces a verifiable bound on settlement liability. See the [protocol](PROTOCOL.md) for the accounting and solvency proof.

### Functional requirements

| ID | Requirement |
|---|---|
| P01 | Create and fund immutable groups with 2–8 atomic outcomes, strictly ordered strikes and a fixed expiry. |
| P02 | Use a program-controlled test collateral mint and ordinary SPL Token mints for atomic outcomes, wrapper claims and LP shares. |
| P03 | Allow complete-set split/merge and reversible, fully backed union wrapping; all conversions atomic. |
| P04 | Buy/sell atomic claims or nonempty proper subsets through one deterministic quadratic cost function; enforce user price bounds and on-chain solvency. |
| P05 | Allow LP funding and withdrawal before opening; lock LP principal during open/frozen phases; distribute residual collateral after resolution. |
| P06 | Calculate and expose exact marginal prices, finite trade quotes, per-outcome liability, maximum liability and free collateral. |
| P07 | Freeze trading at expiry and permit any signer to settle using the committed scenario proof; redeem winning atomic claims. |
| P08 | Provide a typed SDK that reproduces exact quotes and builds every instruction, and a usable browser application. |
| P09 | Ship deterministic scenario fixtures, deployment scripts and reproducible benchmarks, and pass the release acceptance in §5. |

## 2. Users and workflows

**Market creator:** sets the asset label, price partition, expiry, liquidity parameter, fee and immutable scenario root; initializes mints; opens only when the required reserve is present. The creator cannot change market parameters, withdraw others' collateral, choose a different winning outcome or bypass proof verification.

**Trader:** connects a compatible Solana wallet, obtains collateral from the faucet, views atomic and derived marginal prices, requests an exact quote, approves an atomic transaction, optionally wraps/unwraps a union claim, and redeems winning claims after resolution. Trade quotes must distinguish marginal price, average execution price, fee and rounding.

**Liquidity provider:** deposits collateral for shares during funding, can withdraw before opening, sees locked capital, liabilities and the maximum modeled AMM loss, and withdraws a proportional residual after settlement. No live liquidity addition, live share redemption or guaranteed yield. Shares may be transferred through SPL Token; they are not redeemable while locked.

**Integrator:** obtains group state and independently reproduces quotes using integer SDK functions; builds transactions without privileged backend services.

## 3. Supported markets, environment and non-goals

- Solana Devnet is the public deployment environment; local validator and in-process SVM support development and testing. Mainnet deployment, production configuration, flows for production wallets, production RPC or deployed protocol dependencies, and a production release are outside scope. All demo balances have no monetary value. See the [security model](SECURITY.md) for network and token restrictions.
- Each deployment uses one Sors-controlled six-decimal test collateral mint, displayed as `tUSDC`; the symbol is a display label and the mint is identified by address. Claims and LP shares use the same decimal precision.
- Atomic outcomes: `n = strikes.length + 1`, 2–8 inclusive. A single group has a single terminal price source commitment. At threshold equality, the price belongs to the lower interval (see protocol).
- Fixed liquidity parameter `b`, fixed fee 0–100 bps (default demo 20), immutable after group creation. No dynamic liquidity coefficient or cross-group pooled liabilities. Each group is economically isolated.
- Group parameters, strike order, outcome indices, settlement commitment and hash format are immutable. Resolution is deterministic; free-text interpretation, LLMs, ML, probabilistic oracles, discretionary resolution and arbitrary cross-event semantic relationships are outside scope.
- Settlement uses an openly reproducible committed fixture; it is not evidence of actual asset prices. Asset labels are illustrative, not a live oracle feed.
- External perpetuals, leverage, lending, liquidation, real-world insurance, bridging, high-frequency keepers, generalized MILP, live NAV redemption and on-chain Monte Carlo are outside scope. The protocol does not imply positive LP returns or production viability.

## 4. Application and integration requirements

Clients integrate through the SDK with an explicitly configured, verified Devnet or Localnet RPC; they must not fall back to another cluster or offer a production network. Network verification is a fail-closed genesis check. The SDK decodes group state, derives canonical vault and token-account addresses, computes exact prices, liabilities, trade fees, slippage bounds and LP residual estimates, and builds protocol instructions. Clients read live vault and inventory balances from the canonical SPL Token accounts through verified RPC. Direct IDL integrations must meet the same requirements. The SDK-based scripts exercise the lifecycle in §5.

Confirm transactions and refresh from authoritative accounts; a submitted transaction is not a confirmed fill. Show pending transactions and errors explicitly. If submission or confirmation status is unknown, say so; do not present it as a confirmed fill or a failed transaction. Identify collateral by its mint address; `tUSDC` is its display symbol. A client that presents Sors markets to users must disclose before signing that the market settles to a committed scenario price, not an observed market price or an external oracle, and must show when LP capital is locked.

The responsive browser application uses the SDK and a compatible Solana wallet adapter. It provides group listing and creation, a market view with the partition and exact derived prices, market details with vault balance and liabilities, and a buy/sell panel with quantity, exact quotes, fees and slippage bounds. It also supports inventory, split/merge/wrap/unwrap, LP deposits and withdrawals with residual estimates, resolution and redemption. Keep the active network visible throughout the app and on every transaction screen: 'Solana Devnet' on the public deployment and 'Localnet' only in developer builds. The public app uses an explicitly configured, verified Devnet RPC; developer builds may use an explicitly configured, verified Localnet RPC. The indicator does not replace the fail-closed genesis check. Beyond required indicators, status, and disclosures, show only the information and controls needed for the current task. Identify collateral as `tUSDC` and describe the asset (Sors-controlled test token issued by the program faucet, the active deployment's mint address, not Circle USDC, no monetary value) in one central asset-information view rather than on every screen. In each market's rules and in the transaction review shown before signing, disclose: "This market settles to a committed scenario price, not an observed market price or an external oracle."

## 5. Deployment and release acceptance

Create a group with four price ranges, fund a vault, demonstrate consistent threshold quotes from the atomic price vector, execute buys and sells, show an atomic reversible union conversion, show the collateral liability before/after trades, resolve a committed terminal price, redeem a winner and withdraw LP residual. Verify rejection of an invalid proof, a buy whose maximum payment is below the quote, and a funding withdrawal exceeding the caller's LP share balance. Run the lifecycle with the SDK-based scripts and through the browser application, verifying the network indicator on every transaction screen and the settlement disclosure in market rules and the pre-signing review. Use real local/Devnet transactions without any mainnet service; static mockups are not acceptance.

## 6. Research evaluation

Compare a shared group against explicitly specified independent binary markets and an LMSR research baseline with matched liquidity/depth or matched worst-case budget. Measure capital, price coherence, finite trade cost, LP terminal wealth, execution resource usage and failure modes. Do not imply a universal advantage against existing protocols or infer real trading demand from simulated results. Use the reproducible methodology in [Testing](TESTING.md).
