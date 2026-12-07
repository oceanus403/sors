//! Shared LiteSVM harness. Requires `anchor build` to have produced `target/deploy/sors.so`.

use std::path::PathBuf;

use litesvm::LiteSVM;

pub fn program_so_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../target/deploy/sors.so")
}

/// Fresh LiteSVM instance with the Sors program loaded at its declared ID.
pub fn svm() -> LiteSVM {
    let mut svm = LiteSVM::new();
    let path = program_so_path();
    let bytes = std::fs::read(&path)
        .unwrap_or_else(|e| panic!("missing {} (run `anchor build`): {e}", path.display()));
    svm.add_program(sors::ID, &bytes)
        .expect("load sors program");
    svm
}
