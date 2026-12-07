//! Protocol constants. Seeds are ASCII domain prefixes; integer seed parts are little-endian.

pub const CONFIG_SEED: &[u8] = b"config";
pub const TEST_MINT_SEED: &[u8] = b"test-mint";
pub const GROUP_SEED: &[u8] = b"group";
pub const LP_MINT_SEED: &[u8] = b"lp-mint";
pub const ATOM_MINT_SEED: &[u8] = b"atom-mint";
pub const WRAPPER_SEED: &[u8] = b"wrapper";
pub const WRAP_MINT_SEED: &[u8] = b"wrap-mint";

/// Account layout version written into every program-owned state account.
pub const STATE_VERSION: u8 = 1;

/// Decimals of the test collateral, atomic claims, wrapper claims and LP shares.
pub const TOKEN_DECIMALS: u8 = 6;

pub const MIN_ATOMS: usize = 2;
pub const MAX_ATOMS: usize = 8;
pub const MAX_STRIKES: usize = MAX_ATOMS - 1;

pub const MIN_LIQUIDITY_B: u64 = 1_000_000;
pub const MAX_LIQUIDITY_B: u64 = 1_000_000_000_000;

/// Bound on |q[i]|, l[i] and the quantity of any single operation.
pub const MAX_QUANTITY: u64 = 1_000_000_000_000;

pub const MAX_FEE_BPS: u16 = 100;
pub const BPS_DENOMINATOR: u64 = 10_000;

pub const MAX_PROOF_DEPTH: u8 = 16;
pub const MAX_ASSET_LABEL_LEN: usize = 12;

/// Per-call faucet bound in collateral base units (1,000 test tokens).
pub const MAX_FAUCET_AMOUNT: u64 = 1_000_000_000;

pub const SCENARIO_LEAF_DOMAIN: &[u8] = b"SORS_SCENARIO_LEAF_V1";
pub const SCENARIO_NODE_DOMAIN: &[u8] = b"SORS_SCENARIO_NODE_V1";
