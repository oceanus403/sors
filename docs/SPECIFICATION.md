# Product specification

## 1. Purpose and scope

Sors is a self-contained test-network protocol for capital-efficient combinatorial prediction markets. A market group is a finite partition of a single terminal integer price at a fixed expiry. Traders acquire or sell claims on individual outcomes or unions of outcomes. Liquidity providers fund a common quadratic market maker and receive transferable shares of the residual collateral. The same program enforces all pricing, issuance, collateral and redemption rules.

The user-facing value is coherent prices across related contracts, conversion of equivalent claims before settlement, reduced collateral duplication relative to independent fully collateralized books, and transparent maximum settlement liability. This is a protocol and functioning demonstration, not a claim of production viability or positive LP returns.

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
| P08 | Provide a typed SDK, usable Devnet web application, deterministic scenario fixtures, scripts and reproducible benchmarks. |
| P09 | Demonstrate group creation, funding, conversion, buy/sell, expiry, settlement, redemption and LP exit without requiring a mainnet service. |

## 2. Users and workflows

**Market creator:** sets the asset label, price partition, expiry, liquidity parameter, fee and immutable scenario root; initializes mints; opens only when the required reserve is present. The creator cannot change market parameters, withdraw others' collateral, choose a different winning outcome or bypass proof verification.

**Trader:** obtains explicitly labeled test collateral, connects a Devnet/local wallet, views atomic and derived marginal prices, requests an exact quote, approves an atomic transaction, optionally wraps/unwraps a union claim, and redeems winning claims after resolution. Trade quotes must distinguish marginal price, average execution price, fee and rounding.

**Liquidity provider:** deposits collateral for shares during funding, can withdraw before opening, sees locked capital, liabilities and the maximum modeled AMM loss, and withdraws a proportional residual after settlement. No live liquidity addition, live share redemption or guaranteed yield. Shares may be transferred through SPL Token; they are not redeemable while locked.

**Integrator:** obtains group state and independently reproduces quotes using integer SDK functions; builds transactions without privileged backend services.

## 3. Market and network constraints

- Solana Devnet for public deployment; local validator and in-process SVM for tests. No production configuration, wallet flow, RPC dependency, deployed protocol dependency or release target. All demo balances have no monetary value.
- One test collateral mint per protocol deployment, six decimals, legacy SPL Token program (not Token-2022); same decimals for all claims/shares. No transfer hooks, transfer fees or freeze authority. No untrusted token substitutes.
- Atomic outcomes: `n = strikes.length + 1`, 2–8 inclusive. A single group has a single terminal price source commitment. At threshold equality, the price belongs to the lower interval (see protocol).
- Fixed liquidity parameter `b`, fixed fee 0–100 bps (default demo 20), immutable after group creation. No dynamic liquidity coefficient or cross-group pooled liabilities. Each group is economically isolated.
- Group parameters, strike order, outcome indices, settlement commitment and hash format are immutable. No free-text interpretation, LLM, ML, probabilistic oracle or discretionary resolution. No arbitrary cross-event semantic relationships.
- Settlement uses an openly reproducible committed fixture; it is not evidence of actual asset prices. Asset labels are illustrative, not a live oracle feed.
- No external perpetuals, leverage, lending, liquidation, real-world insurance, bridging, high-frequency keeper, generalized MILP, or promises of LP profit. No live NAV redemption or on-chain Monte Carlo.

## 4. Demo acceptance

Create a group with four price ranges, fund a vault, demonstrate consistent threshold quotes from the atomic price vector, execute buys and sells, show an atomic reversible union conversion, show the collateral liability before/after trades, resolve a committed terminal price, redeem a winner and withdraw LP residual. Show that an invalid proof, out-of-slippage trade and insufficient collateral withdrawal fail. Display network and test-scenario status on every transaction screen. Use real local/Devnet transactions; static mockups are not acceptance.

## 5. Research evaluation

Compare a shared group against explicitly specified independent binary markets and an LMSR research baseline with matched liquidity/depth or matched worst-case budget. Measure capital, price coherence, finite trade cost, LP terminal wealth, execution resource usage and failure modes. Do not imply a universal advantage against existing protocols or infer real trading demand from simulated results. Use the reproducible methodology in `TESTING.md`.
