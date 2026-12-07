# Verification and benchmarks

Verification covers exact pricing, shared collateral solvency, conversion and settlement, as well as the cost of executing those operations. Use the [README build and test commands](../README.md#build-and-integrate) for the workspace suites. Local automated tests require no external RPC; a Devnet smoke test is a separate action. The sections below specify coverage and release requirements, not a record of completed checks.

Report results from executable tests or actual transactions with commands, seeds or deterministic input traces, toolchain versions and commit SHA. The [protocol examples](PROTOCOL.md#7-normative-example) are arithmetic fixtures, not empirical measurements.

## 1. Pure math

Test exact q=0, protocol example, one active outcome, multiple active outcomes, ties, q translations, negative q, active set boundary, maximum bounds and malformed input. Verify rational numerators sum to denominator, nonnegative prices, subset and complement identities, monotone threshold prices, convex finite-difference direction, translation of C, and the reserve bound for every outcome. Cross-check projection against a second small exhaustive active-set reference (enumerate nonempty subsets for n<=8, test KKT inequalities) using exact rational arithmetic. This is independently implemented, not a call to the production projection.

Test signed ceiling for positive/negative integers and fractional values, fee rounding, zero gross, sell net zero, overflow, cast rejection, masks and min/max slippage. Test that exact cost differences telescope, while rounded paid increments never create a profitable closed trade cycle at a fixed state with no intervening external trade. Test complete-set price identity at the potential level and executable split/merge parity. Use deterministic property-based seed and reproducible exhaustive small domains. Any seeded test generator is only a test input source, never a product decision procedure.

## 2. Program integration

Use LiteSVM/Mollusk or equivalent supported local execution plus an actual local validator for transaction serialization/IDL/SDK end-to-end integration. Tests must exercise real SPL CPIs, not stub token balance changes. Include real token mint/transfer/burn, wallet signing and rejected transaction state comparisons.

| Suite | Minimum cases |
|---|---|
| Initialization | invalid n/strikes/b/fee/expiry/depth/index, duplicate group/atom, partial setup, insufficient reserve, wrong mint, successful group open |
| Funding | deposit/withdraw 1:1, unauthorized withdraw, late funding, cancel before/after expiry, residual with donations, share transfer and voluntary burns |
| Split/merge | all atoms, q unchanged, liability updates, insufficient user balance, wrong order/count/mint, 8-atom maximum, insufficient collateral rejection |
| Trades | exact expected gross/fee, buy/sell singleton and union, multiple users, zero-price boundary, slippage, expiry, amount caps, stale quotes, all possible winner solvency |
| Wrappers | each valid mask type, staged initialization, wrong escrow/mint/group, duplicate aliases, donation and direct wrapper burn, unwrap after expiry/resolution, winner reserve includes escrowed atoms |
| Resolution | depth 0 and max depth, wrong nonce/root/index/sibling count/group, proof replay, before expiry, strike equality, price extremes, exact winner, repeated resolution |
| Claims/LP | winner redemption, losing claim rejection, partial and final LP exit, LP exits before/after winner redemption, min receipt, zero residual consent, external burns, all shares voluntarily burned |
| Adversarial | wrong program/authority, writable alias, cross-group account substitution, malformed remaining accounts, arithmetic errors, no state change after rejected CPI or instruction |
| Concurrency | two competing quotes on same group; second fails or executes within bounds, disjoint groups isolated |
| Network | explicit supported config, wrong genesis fail closed before signing, no fallback, secret scan, no production endpoint or deployment path |

Use at least one fixed exhaustive small-state transition suite and deterministic long operation traces across several groups. After every successful transition, read actual token state and assert all applicable I01–I14 invariants. Before and after every expected failure, compare financial state; transaction fee payer balance may change and must not be confused with protocol state. Test LP exit and winner redemption in both orders. Document coverage limitations.

The small-state LiteSVM suite exhausts all one- and two-transaction sequences, including rejected prefixes, for n=2 and n=3. It starts from funded, open groups at expiry−1 and expiry with a separate committed observation for each possible winner. The alphabet uses fixed quantities (12 units for Sors operations, one for direct SPL burns/donations), every proper trade mask, and one wrapper mask (0b011) for n=3. The separate randomized trace interleaves two n=8 groups over 2,048 transactions with xorshift seed `0x5052532408a1b2c3`. These traces do not exhaust larger amounts or states, longer sequences, account permutations, or deployment environments.

## 3. Cross-language, end-to-end and UI

Generate reviewed JSON fixtures with decimal strings for integers (no loss through JSON Number). Include projection rational, cost rational, gross, fee, masks, next q, reserve bound, leaf hash, Merkle root/proof, winner and LP share payout. Rust and SDK must both consume them. For hashes, compare at least one vector against an independent standard SHA-256 implementation. Test PDA derivation and builders against actual IDL. Local end-to-end tests run the SDK-built lifecycle against a fresh local validator: create, faucet, fund, open, trade, wrap/unwrap, expiry, resolve, redeem, LP exit and rejected slippage. The harness also refuses to reuse an already-running RPC at the selected port. A separate script-security test verifies that a genesis mismatch aborts the next signing batch before blockhash retrieval or submission. Browser tests cover the same lifecycle through the application, plus wallet rejection, network mismatch, the network indicator, the central collateral information, and the settlement disclosure in market rules and the pre-signing review. Local deterministic clock controls may be used in test harness only; never bypass production instruction clock checks.

## 4. Research baselines

The [research runner and results](../benchmarks/research/README.md) provide reproducible synthetic comparisons with independent books and LMSR references. Use the following methodology to interpret and extend those comparisons.

Implement deterministic benchmark runners outside the financial path. Baseline A: independent fully collateralized binary books, with explicit assumption that each separately issued YES/NO pair is backed at par, no cross-book netting. Baseline B: independent binary LMSR and shared n-outcome LMSR, using reference high precision arithmetic or explicitly bounded numerical error; never use floating-point results for protocol authorization. Match worst-case loss budget (`b_LMSR * ln(n)` for shared n-outcome, sum of per-book budgets for independent books) or match initial quoted depth in a separately labeled experiment. Do not simultaneously claim both were matched unless verified. Quadratic baseline uses exact protocol arithmetic; fee and rounding differences must be reported separately.

Use fixed price-range fixtures with 2, 4, 8 atoms, identical terminal scenarios and trade streams. Include balanced, one-sided, threshold-overlap, inventory netting, jump and boundary sequences. Where different AMMs reject a trade, report acceptance rates and compare matched accepted subsequences separately; do not silently discard losses. Enumerate terminal payouts across all atoms. Report independently collateral required, theoretical max liability, capital actually locked (including reserve), liquidity at specified price impact, absolute coherence violation (negative or non-unit-sum atoms, nonmonotone thresholds, inconsistent unions), LP terminal wealth/net loss, fee income, accepted/rejected trades, and conversion capital unlocked. Distinguish gross notional, locked capital and payout. No claims of realized profit or real customer demand from synthetic data. An example with mutually exclusive 1,000-unit YES liabilities in three independent fully backed books needs 3,000 units of isolated gross backing versus 1,000 maximum shared terminal liability; this does not include AMM seed capital or imply that mature competitors require 3,000.

## 5. Runtime benchmark

Runtime measurements are separate from the synthetic research results: they characterize transactions executing the SBF program. See the [benchmark guide](../benchmarks/runtime/README.md) for reproduction steps and the [localnet report](../benchmarks/runtime/localnet.json) for recorded measurements.

Build and execute the actual release program. Measure n=2,4,8, singleton, widest proper mask, full-set operations and Merkle depth 0/16. Pre-create ATAs for core transaction measurements; report setup transactions and rent separately. Use `simulateTransaction` unitsConsumed and actual confirmed transaction metadata when available; record success, requested CU, used CU, serialized byte size, writable accounts, signatures, lamports (base/priority separately where possible), RPC/cluster and toolchain version. Record actual fee instead of a USD conversion. Record sample counts, median/p95/max where meaningful; distinguish local results from Devnet results. Include failed transactions and conditions.

| Operation | Engineering target (not measured) |
|---|---:|
| Split / merge, n<=8 | <= 250,000 CU |
| Wrap / unwrap, widest mask | <= 350,000 CU |
| Buy / sell, widest mask | <= 350,000 CU |
| LP deposit / withdraw / exit | <= 200,000 CU |
| Resolve, max proof depth | <= 300,000 CU |
| Redeem | <= 150,000 CU |

Hard release gate: every supported atomic operation must serialize within the actual supported transaction packet limit (legacy/v0 target 1,232 bytes) and fit the actual cluster compute limit (current documented target 1,400,000 CU), with a documented margin (target <=80% of hard CU limit). Check the current runtime rather than assuming constants. If an engineering target is missed but hard gates are met, report the measured value and reason; if a hard gate fails, do not mark the supported configuration complete. v0/ALT may be used; no non-atomic financial fallback. No high-frequency keeper or recurring on-chain price writes.

## 6. Release checks

Run format, lint, Rust tests, program build, integration suite, SDK typecheck/tests, web lint/typecheck/build, browser and local E2E, reference benchmarks, dependency/secret/configuration review. Run a verified Devnet smoke test using only test assets and a fresh non-production wallet. Capture public program ID, confirmed signatures for group setup/trade/settlement/redemption/LP exit and commit SHA. Mark failures/skips explicitly. README commands must work from a clean checkout. Raw benchmark outputs may be committed only when reproducible, sanitized, clearly labeled and directly useful to validate performance; do not commit private keys, local caches, session traces or arbitrary logs.
