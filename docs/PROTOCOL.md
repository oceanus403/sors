# Protocol and mathematics (normative)

A market group prices related claims with one quadratic cost function over a partition of the terminal price. The accounting below ties their payoffs and conversions to a shared collateral vault and gives a bound on the required AMM reserve.

## 1. Units and outcome space

Every token amount, price tick and cash amount is an integer; token decimals are six. One token of a winning claim pays one collateral token. A quantity of `a` base units of a winning claim pays `a` collateral base units. No floating point in on-chain execution or SDK quote authorization. Use checked `i128` for signed intermediate arithmetic, checked `u128` for unsigned products (including LP payout), and checked `u64` token quantities. The bounds below are part of the supported protocol, not merely UI constraints.

For strictly increasing positive strikes `K[0..n-2]` (u64 micro-price units), outcome 0 is `S <= K[0]`; outcome i is `K[i-1] < S <= K[i]`; outcome n-1 is `S > K[n-2]`. Equivalently winner is the number of strikes strictly below S. Terminal price S is u64. All possible prices map to exactly one atom.

A mask is a u16 bitset, bit i denotes atom i; no bits outside n. `ALL=(1<<n)-1`. A nonempty proper subset represents a binary claim with payoff one iff the winner is in its mask. A union wrapper is a claim backed by exactly the same quantity of every atomic claim included in the mask. No nested wrappers. Empty/full masks cannot be traded through the AMM; full set is split/merged at par. Singleton claims use the atomic mint directly.

## 2. State and accounting

Per group:

- `q[i]`: signed net AMM-issued units of atom i (buys increase, sells decrease), initialized to zero. External split/merge and wrappers do not update q.
- `l[i]`: conservative protocol-tracked outstanding liability units for atom i, initialized to zero; every protocol mint increases and every protocol burn decreases it. Ordinary SPL holder burns outside Sors can only reduce actual mint supply; they do not reduce l. Transfers/wrapping do not change l.
- `V`: actual collateral amount in the canonical group vault account; read live from SPL Token, never trust an off-chain balance. `L=max(l)` before resolution; `free=V-L`.
- `b`: fixed quadratic liquidity parameter, 1,000,000..1,000,000,000,000 base units inclusive.
- `|q[i]| <= 1,000,000,000,000`; `0 <= l[i] <= 1,000,000,000,000`; operation quantity 1..1,000,000,000,000. n <= 8. All arithmetic and conversions checked. Amounts outside these bounds reject atomically.

For each atom, actual SPL mint supply <= l. Because SPL holders can burn their own tokens, this inequality is intentionally conservative. Do not assume equality. Only the group PDA can mint claims and LP shares. User burns never grant rights to other assets. No administrative sweep of unsolicited deposits. If all LP shares are voluntarily burned, any residual collateral with no claimant remains locked; winner redemption is unaffected.

## 3. Quadratic cost-function market maker

![One market partitions all outcomes, prices a range selection and verifies shared vault solvency.](assets/market-mechanism.svg)

The real-valued mathematical potential is

`C(q) = max_{p in simplex} (q·p - (b/2) * sum_i p_i^2)`.

`simplex = {p_i >= 0, sum p_i = 1}`. Marginal atom prices `p=projection_simplex(q/b)`; derived marginal price is the sum over its mask. `C(q+t*1)=C(q)+t`. Marginal prices are not a guarantee of future event probabilities or finite trade quotes.

### Exact integer implementation

Sort active q entries descending with index as tie breaker. Compute running sums. Choose largest k in 1..n satisfying `k * sorted_q[k-1] > sum_top_k - b`. This always exists for b>0. Let `A=sum_top_k` and `B=sum_top_k(q_i^2)`. For each atom use exact numerator `max(0, k*q_i - A + b)` with common denominator `k*b`. The numerators sum exactly to the denominator. Return rational prices; UI may display rounded approximations but never feed them back into authorization.

Potential rational form:

`C(q) = N / (2*b*k)`, where `N = k*B - (A-b)^2`.

For q_old and q_new, form signed difference numerator `D = N_new*k_old - N_old*k_new`, denominator `d = 2*b*k_old*k_new` (strictly positive). Compute **mathematical signed ceiling** `gross = ceil(D/d)`; for negatives round toward zero, for positives round upward; implement quotient/remainder explicitly, not a naive `(D+d-1)/d` on signed data. Thus every trade contributes at least its exact potential increment to vault cash. Reject overflow, zero gross, or a sign inconsistent with the side. No approximate exponentials, external solver or rounding-based collateral subsidy. With stated bounds, i128 intermediates have ample headroom; nevertheless use checked operations.

For a quantity a and mask M, buy adds a to q and l for each set bit; sell subtracts a from q and l for each set bit (require sufficient user token balance and nonnegative l). All selected atomic claims must be minted/burned together in one transaction. No quote based solely on a marginal price.

Fee `f=ceil(abs(gross)*fee_bps/10000)` using integer arithmetic. Buy transfers `gross+f` collateral from trader and mints a of every selected atom. Sell burns a of each selected atom and pays `-gross-f` collateral; reject if net payout <= 0. Fee accrues to group collateral, not an admin. Buy enforces `total_paid<=max_payment`; sell enforces `net_received>=min_receipt`; both require positive bounds and `Clock.unix_timestamp < expiry`. Client must construct slippage limits from exact integer quotes. Zero gross trades are rejected; this is an explicit behavior at the boundary of the quadratic model. Some atom prices can reach exactly zero or one. No artificial clamp that breaks coherence.

### Bounded loss and solvency

`C(0) = -b/(2n)`. For each atom i, evaluating the maximum at unit vector e_i yields `C(q)>=q_i-b/2`. Therefore `q_i-[C(q)-C(0)]<=b*(n-1)/(2n)`. Define minimum initial reserve `R=ceil(b*(n-1)/(2n))` in collateral base units. This is an idealized bound on loss of the fixed-b AMM (before fees); it is not a guarantee of positive LP returns.

Let d_net be the signed net complete-set split quantity minus merge quantity, tracked here for proof only. Before resolution, `l_i=q_i+d_net` by construction (ignoring direct SPL burns, which do not change l). Starting with V0>=R, each split/merge adds/subtracts d_net cash and each trade adds at least its exact potential increment; fees and donations only increase cash. Thus V>=max(l) for all permitted operations. Independently enforce that inequality after every collateral-changing or claim-issuing instruction, and require pre-operation solvency. Do not rely on the proof alone in code. Reload vault state after CPI or verify against checked expected balance and reload as needed. No open-phase LP withdrawal.

## 4. Complete-set and wrapper operations

![Complete sets split and merge at par; union wrappers escrow existing atomic claims.](assets/asset-conversions.svg)

- Split(a): transfer a collateral into the vault and mint a of all n atomic claims to user; l += a for all i, q unchanged. Merge(a): burn a of each atomic claim from the user and return a collateral; l -= a for all i, q unchanged. Both allowed only in Open before expiry; require all legs atomically and verify post-solvency.
- Wrap(M,a): transfer a of each selected atomic token into the canonical per-mask escrow token account(s); mint a wrapper units. Unwrap(M,a): burn a wrapper units and return a of each selected atom from escrow. Wrapper masks contain at least two bits and exclude ALL. Wrap only in Open before expiry; unwrap in Open, Frozen or Resolved, with no expiry restriction. No fee. Canonical wrapper escrow balances must each be >= actual wrapper supply. Direct donations/burns are allowed by SPL and cannot justify extracting excess backing. No nested wrapper or direct wrapper payout; unwrap then redeem.
- Initialize wrappers permissionlessly for valid masks while Open before expiry. If account creation requires staging, activation requires all canonical mints/escrows initialized and verified. No wrapping before activation. No value moves during setup. Wrappers do not create additional settlement liabilities; underlying atoms already count.

## 5. LP lifecycle

![Market lifecycle from Funding and Open to expiry, resolution, winner redemption and LP exit, with the Funding cancellation path.](assets/market-lifecycle.svg)

Funding phase: deposit a test collateral, mint a LP shares (1:1); withdraw a shares for a collateral, burn shares. No outcome issuance in Funding. Require at least one outstanding share and vault balance >=R before creator may open. No deposits after opening. Creator can cancel only while Funding; anyone can cancel a still-Funding group at or after expiry. Canceled group has no outstanding claims and residual LP withdrawals use the same pro-rata rule below with winner supply zero. No admin access to LP funds.

Open -> Frozen occurs logically when `Clock.unix_timestamp >= expiry` even if no freeze instruction was sent. All trade, split, merge, wrap and funding instructions check the clock on-chain. An explicit permissionless freeze instruction may persist this state. No early close or emergency admin settlement. Unwrap remains available.

Resolved phase: winning atomic mint supply `W` is the live actual SPL supply (includes tokens locked in wrappers). Collateral reserved for claims is W; `E=V-W` is residual LP equity. Require `V>=W`. Redeem(a) burns a winning atomic claims and pays exactly a collateral, reducing V and W equally; losing claims have no cash value. Direct SPL burns can increase E by abandoning claims. LP exit: burn `s>0` shares with current actual LP supply `T>=s>0`; pay `floor(E*s/T)` using checked u128 multiplication (last share receives all E), preserving `V_after>=W`. Reject zero payout unless the caller sets a zero minimum receipt. Before signing a zero-minimum LP exit, clients must warn the signer that the transaction can burn their shares without a payout and require explicit acknowledgement. No reliance on off-chain NAV. LP share burns outside the program relinquish ownership. Full LP exit must not impair outstanding winner claims. Canceled group applies the same residual formula with W=0. All withdrawals enforce user-provided minimum receipt.

## 6. Scenario settlement

Use an immutable SHA-256 Merkle commitment. This verifies fixture consistency, not actual financial market truth. Publish reproducible scenario fixtures and commitment builder; no private or proprietary decision service is needed. Group PDA address is determined before hashing. Fix `depth` (0..16), `leaf_index` (u32, <2^depth), `expiry` and `root` at creation. Use a complete binary tree of 2^depth leaves (depth 0 supports one terminal observation); no implicit padding rule. Canonical byte encoding (no Borsh length prefixes, no string normalization):

```
leaf = SHA256(ASCII("SORS_SCENARIO_LEAF_V1") || group_pubkey[32]
              || leaf_index_le_u32 || expiry_le_i64 || price_le_u64 || nonce[32])
parent = SHA256(ASCII("SORS_SCENARIO_NODE_V1") || left[32] || right[32])
```

Proof contains exactly depth siblings in bottom-up order. At level j use bit j of leaf_index: 0 means current hash on left, 1 on right. Verify root equals stored root, timestamp equals stored expiry by construction, and current Clock time >= expiry. Any signer may submit. Compute winner from strikes, record terminal price and winner, transition once to Resolved; verify canonical winning mint and V>=actual winning supply. No alternate root, mutable timestamp, admin choice, repeat resolution, or mainnet data dependency. Fixture disclosure/availability is a liveness assumption; if no proof becomes available, funds remain locked and no false resolution is permitted. Demo fixtures must be available to all participants. A publicly known fixture is a demonstration, not genuine forecasting.

## 7. Normative example

n=4, b=4,000,000, zero fee, initial q=0. R=1,500,000. Initial price numerators are 4,000,000 each, common denominator 16,000,000. Buy 1,000,000 units of atom 0: q=(1,000,000,0,0,0); prices=(7/16,3/16,3/16,3/16); exact gross=343,750. Sell the same quantity back: gross=-343,750. With 20 bps, buy fee 688; sell fee 688; total buy 344,438, sell receipt 343,062. Full-set split of 1,000,000 costs exactly 1,000,000 and does not change q or marginal prices. These are arithmetic fixtures, not measured transaction results.
