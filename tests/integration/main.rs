//! Cross-module integration tests.

#[test]
fn program_loads() {
    let svm = sors_tests::svm();
    assert!(svm.get_account(&sors::ID).is_some());
}
