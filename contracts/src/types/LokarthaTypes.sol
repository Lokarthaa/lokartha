// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

/// @notice Lifecycle status of a loan.
enum LoanStatus {
    None,
    Submitted,
    UnderReview,
    Approved,
    Rejected,
    Cancelled,
    Active,
    Restructured,
    Repaid,
    Defaulted,
    WrittenOff
}

/// @notice Credit grade assigned by the scoring service.
enum Grade {
    A,
    B,
    C,
    D
}

/// @notice Role of a cooperative signer inside a pool.
enum SignerRole {
    None,
    Officer,
    Manager,
    Supervisor
}

/// @notice Action a cooperative signature authorizes (EIP-712 `Approval.action`).
enum Action {
    StartReview,
    Approve,
    Reject,
    Reverify,
    Cancel,
    Restructure,
    MarkDefault,
    WriteDown,
    Withdraw,
    CancelWithdrawal,
    ProposeChange,
    CancelChange,
    CancelRecovery
}

/// @notice Kind of event minted into the pool receipt ledger.
enum MintKind {
    Deposit,
    Repayment
}

/// @notice Kind of delayed governance change.
enum ChangeKind {
    AddSigner,
    RemoveSigner,
    SetParams,
    SetWithdrawalAccount,
    SetOffRamp
}

/// @notice Tunable pool parameters, bounded by {Limits}.
struct PoolParams {
    uint16[3] aprBps;
    uint16 maxLoanBps;
    uint256 singleApprovalLimit;
    uint16 maxOverrideBps;
    uint32 withdrawDelay;
    uint16 serviceFeeBps;
}

/// @notice A cooperative signer's EIP-712 approval.
struct SignedApproval {
    address signer;
    uint256 nonce;
    uint256 deadline;
    bytes signature;
}

/// @notice Credit score signed by the scoring service (EIP-712 `Score`).
struct Score {
    bytes32 applicationRef;
    Grade grade;
    uint256 recommendedLimit;
    uint8 recommendedMonths;
    bytes32 featureCommitment;
    bytes32 attestationsHash;
    bytes32 rulesVersion;
    uint256 nonce;
    uint256 deadline;
}

/// @notice Initial signer set of a pool, grouped by role.
struct Signers {
    address[] officers;
    address[] managers;
    address[] supervisors;
}

/// @notice Holders of the operational roles the factory grants in its constructor. DEFAULT_ADMIN_ROLE and
///         {Roles.ADMIN} are separate constructor arguments, so nobody operational can grant roles later.
struct InitialRoles {
    address operator;
    address bridge;
    address pauser;
}

/// @notice AccessControl role ids shared by all contracts.
library Roles {
    bytes32 internal constant ADMIN = keccak256("LOKARTHA_ADMIN");
    bytes32 internal constant OPERATOR = keccak256("LOKARTHA_OPERATOR");
    bytes32 internal constant BRIDGE = keccak256("LOKARTHA_BRIDGE");
    bytes32 internal constant PAUSER = keccak256("LOKARTHA_PAUSER");
}

/// @notice Protocol-wide hard limits and default parameter values.
/// @dev Amounts are in MockIDRX units: 1 Rupiah = 100 units.
library Limits {
    /// @dev Units per Rupiah (MockIDRX has 2 decimals).
    uint256 internal constant RUPIAH = 100;
    /// @dev Basis-point denominator.
    uint256 internal constant BPS = 10_000;

    /// @dev Principal bounds: Rp2.000.000 to Rp25.000.000.
    uint256 internal constant MIN_PRINCIPAL = 200_000_000;
    uint256 internal constant MAX_PRINCIPAL = 2_500_000_000;
    /// @dev Loan term bounds in months.
    uint8 internal constant MIN_MONTHS = 3;
    uint8 internal constant MAX_MONTHS = 36;
    /// @dev Length of one repayment month: installment k is due `k * DAYS_PER_MONTH` days after the schedule starts.
    uint256 internal constant DAYS_PER_MONTH = 30;

    /// @dev Yearly rate bounds in bps (7.5% to 12%) for a loan, whether a pool grade sets it or a direct lender does.
    uint16 internal constant MIN_APR_BPS = 750;
    uint16 internal constant MAX_APR_BPS = 1200;

    /// @dev Parameter bounds.
    uint16 internal constant MAX_SERVICE_FEE_BPS = 2000;
    uint32 internal constant MIN_WITHDRAW_DELAY = 5 minutes;
    uint16 internal constant MIN_MAX_OVERRIDE_BPS = 10_000;
    uint16 internal constant MAX_MAX_LOAN_BPS = 10_000;

    /// @dev Delays and windows.
    uint256 internal constant CHANGE_DELAY = 72 hours;
    uint256 internal constant RECOVERY_DELAY = 7 days;
    /// @dev After a signer recovery executes, the payout destination (off-ramp, withdrawal account) is frozen this long.
    uint256 internal constant RECOVERY_COOLDOWN = 7 days;
    uint256 internal constant DEFAULT_AFTER_DAYS = 90;
    uint8 internal constant MAX_RESTRUCTURES = 2;
    uint256 internal constant ATTESTATION_TTL = 30 days;
    /// @dev How long ago an attested evidence period may have ended: wide enough for the API's 30-day freshness of a
    ///      full period, or a merged monthly set that ends the month before, plus processing time.
    uint256 internal constant MAX_PERIOD_AGE = 45 days;
    /// @dev How long an approved loan can wait for disbursement before it must be approved again.
    uint256 internal constant APPROVAL_TTL = 14 days;

    /// @dev Bound on signers per role, keeps signer loops finite.
    uint256 internal constant MAX_SIGNERS_PER_ROLE = 10;

    /// @dev Default parameters for a new pool.
    uint16 internal constant DEFAULT_APR_A_BPS = 900;
    uint16 internal constant DEFAULT_APR_B_BPS = 1050;
    uint16 internal constant DEFAULT_APR_C_BPS = 1200;
    uint16 internal constant DEFAULT_MAX_LOAN_BPS = 2000;
    uint256 internal constant DEFAULT_SINGLE_APPROVAL_LIMIT = 1_000_000_000;
    uint16 internal constant DEFAULT_MAX_OVERRIDE_BPS = 12_000;
    uint32 internal constant DEFAULT_WITHDRAW_DELAY = 24 hours;
    uint16 internal constant DEFAULT_SERVICE_FEE_BPS = 0;
}
