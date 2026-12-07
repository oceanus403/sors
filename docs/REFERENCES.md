# Technical references

Sors uses a fixed quadratic cost function over a finite outcome simplex, not a new general-purpose combinatorial solver. The following work supplies its mathematical and implementation foundations. The specific accounting, rounding and scenario rules are defined in PROTOCOL.md and must be verified independently.

## Market-making and optimization

- Abernethy, J., Chen, Y., Vaughan, J. W. (2013). *Efficient Market Making via Convex Optimization, and a Connection to Online Learning.* ACM Transactions on Economics and Computation. [Publication](https://www.microsoft.com/en-us/research/publication/efficient-market-making-via-convex-optimization-and-a-connection-to-online-learning/). Convex conjugate cost functions, coherent feasible price sets and bounded market-maker loss.
- Abernethy, J., Chen, Y., Vaughan, J. W. (2011). *An Optimization-Based Framework for Automated Market-Making.* [Publication](https://www.microsoft.com/en-us/research/publication/an-optimization-based-framework-for-automated-market-making/). General optimization-based market design.
- Duchi, J., Shalev-Shwartz, S., Singer, Y., Chandra, T. (2008). *Efficient Projections onto the l1-Ball for Learning in High Dimensions.* ICML. [DOI](https://doi.org/10.1145/1390156.1390191). Relevant simplex projection algorithm; Sors uses exact rational arithmetic and bounded arrays, not a learned model.
- Kroer, C., Dudík, M., Lahaie, S., Balakrishnan, S. (2016). *Arbitrage-Free Combinatorial Market Making via Integer Programming.* [arXiv:1606.02825](https://arxiv.org/abs/1606.02825). General combinatorial pricing and complexity; Sors deliberately restricts the outcome space rather than using a MILP solver in the runtime.
- Moallemi, C. C., Robinson, D. (2024). *pm-AMM: A Uniform AMM for Prediction Markets.* [Research article](https://www.paradigm.xyz/2024/11/pm-amm). Alternative liquidity and LVR model. Not an implementation dependency or a claim that Sors inherits its uniform-loss properties.

## Platform documentation

- [Solana transaction fees](https://solana.com/developers/docs/core/fees) and [fee structure](https://solana.com/developers/docs/core/fees/fee-structure).
- [Solana transaction cost and simulation](https://solana.com/developers/cookbook/transactions/calculate-cost).
- [Solana core transactions](https://solana.com/docs/core/transactions).
- [Solana token documentation](https://solana.com/docs/tokens).
- [Anchor documentation](https://www.anchor-lang.com/docs).

Runtime limits, dependency versions and benchmark results must be verified for the actual target environment; these links are not proof of measured performance.
