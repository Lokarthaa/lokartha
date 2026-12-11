// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Grade, LoanStatus, MintKind, Score, SignedApproval} from "../types/LokarthaTypes.sol";

/// @notice Terms the cooperative approves for a loan.
/// @param principal Approved principal, in token units.
/// @param termMonths Number of monthly installments, 3 to 36.
/// @param decisionCommitment Salted commitment over the off-chain decision record, nonzero.
struct ApproveInput {
    uint256 principal;
    uint8 termMonths;
    bytes32 decisionCommitment;
}

/// @notice On-chain record of a loan. Holds only commitments and amounts, never personal data.
/// @dev Amounts are token units. `monthlyInstallment`, `totalDue` and `totalInterest` are set at disbursement.
///      `approvedAt` is the approval timestamp; the loan must be disbursed within {Limits.APPROVAL_TTL} of it.
struct Loan {
    LoanStatus status;
    Grade grade;
    uint8 termMonths;
    uint8 scheduleMonths;
    uint8 restructureCount;
    uint16 aprBps;
    bytes32 applicationCommitment;
    bytes32 consentCommitment;
    bytes32 featureCommitment;
    bytes32 attestationsHash;
    bytes32 decisionCommitment;
    bytes32 termsCommitment;
    uint256 recommendedLimit;
    uint256 principal;
    uint256 monthlyInstallment;
    uint256 totalDue;
    uint256 totalInterest;
    uint256 paid;
    uint256 principalRepaid;
    uint256 writtenDown;
    uint256 disbursedAt;
    uint256 scheduleStart;
    uint256 scheduleDue;
    uint256 paidSinceSchedule;
    uint256 approvedAt;
}

/// @title IKoperasiPool
/// @notice Callback surface a pool exposes to MockIDRX.
interface IKoperasiPool {
    /// @notice Called by MockIDRX right after tokens are minted to the pool.
    /// @param amount Amount minted, in token units.
    /// @param kind Whether the mint is a deposit or a repayment.
    /// @param ref Off-chain payment reference, unique across all mints and burns.
    /// @param loanId Loan the repayment belongs to, zero for deposits.
    function onMint(uint256 amount, MintKind kind, bytes32 ref, bytes32 loanId) external;

    /// @notice Whether the pool is paused. Governance refuses to execute changes while it is.
    /// @return True when the pool is paused.
    function paused() external view returns (bool);

    /// @notice Cash held by the pool and not committed to a withdrawal.
    /// @return Idle cash, in token units.
    function idleCash() external view returns (uint256);

    /// @notice Principal lent out and not yet repaid or written down.
    /// @return Outstanding principal, in token units.
    function outstandingPrincipal() external view returns (uint256);

    /// @notice Funds reserved for withdrawal requests that are not yet paid out.
    /// @return Pending withdrawals, in token units.
    function pendingWithdrawals() external view returns (uint256);

    /// @notice Pool value: idle cash plus outstanding principal.
    /// @return The pool value, in token units.
    function poolValue() external view returns (uint256);

    /// @notice Recipient of the pool's service fees.
    /// @return The fee recipient address.
    function feeRecipient() external view returns (address);

    /// @notice The governance clone of this pool.
    /// @return The governance address.
    function governance() external view returns (address);

    /// @notice Registers a loan application. OPERATOR only; reverts while paused.
    /// @dev `applicationRef` becomes the loan id and is single-use across all pools.
    /// @param applicationRef Opaque application reference, nonzero and never used before.
    /// @param applicationCommitment Salted commitment over the application, nonzero.
    /// @param consentCommitment Salted commitment over the borrower consent, nonzero.
    function submit(bytes32 applicationRef, bytes32 applicationCommitment, bytes32 consentCommitment) external;

    /// @notice Moves a submitted loan into review. OPERATOR only; reverts while paused.
    /// @param loanId Loan identifier.
    /// @param officer `StartReview` approval from an Officer.
    function startReview(bytes32 loanId, SignedApproval calldata officer) external;

    /// @notice Approves a loan under review. OPERATOR only; reverts while paused.
    /// @dev Needs a scorer-signed score, valid attestations and the signer approvals of the `Approve` action
    ///      (an Officer, plus a Manager when the principal exceeds the single-approval limit).
    /// @param loanId Loan identifier.
    /// @param input Approved terms.
    /// @param score Scorer-signed credit score of this application.
    /// @param scoreSig Scorer signature over the score.
    /// @param attestationIds Attestation ids whose packed hash is `score.attestationsHash`.
    /// @param approvals Signer approvals, positional against the roles required.
    function approve(
        bytes32 loanId,
        ApproveInput calldata input,
        Score calldata score,
        bytes calldata scoreSig,
        bytes32[] calldata attestationIds,
        SignedApproval[] calldata approvals
    ) external;

    /// @notice Rejects a submitted loan or one under review. OPERATOR only.
    /// @param loanId Loan identifier.
    /// @param decisionCommitment Salted commitment over the decision record, nonzero.
    /// @param officer `Reject` approval from an Officer.
    function reject(bytes32 loanId, bytes32 decisionCommitment, SignedApproval calldata officer) external;

    /// @notice Records that an Officer asked for the borrower data to be verified again. OPERATOR only.
    /// @dev Only valid while under review; emits an event and leaves the status unchanged.
    /// @param loanId Loan identifier.
    /// @param reasonCommitment Salted commitment over the reason, nonzero.
    /// @param officer `Reverify` approval from an Officer.
    function requestReverification(bytes32 loanId, bytes32 reasonCommitment, SignedApproval calldata officer) external;

    /// @notice Records the commitment of the terms the borrower confirmed off-chain. OPERATOR only.
    /// @dev Only valid once, while the loan is approved.
    /// @param loanId Loan identifier.
    /// @param termsCommitment Salted commitment over the confirmed terms, nonzero.
    function confirmTerms(bytes32 loanId, bytes32 termsCommitment) external;

    /// @notice Cancels an approved loan before disbursement. OPERATOR only.
    /// @param loanId Loan identifier.
    /// @param officer `Cancel` approval from an Officer.
    function cancel(bytes32 loanId, SignedApproval calldata officer) external;

    /// @notice Sends the principal of an approved, confirmed loan to the pool's off-ramp. OPERATOR only;
    ///         reverts while paused.
    /// @param loanId Loan identifier.
    /// @param offRampRef Off-chain payout reference, for reconciliation.
    function disburse(bytes32 loanId, bytes32 offRampRef) external;

    /// @notice Gives a late loan a new schedule over `newMonths` for what is still owed. OPERATOR only.
    /// @dev Allowed while 1 to 90 days past due, at most twice per loan. `totalDue` does not change.
    ///      Works while paused: it moves no funds.
    /// @param loanId Loan identifier.
    /// @param newMonths Number of monthly installments of the new schedule, 3 to 36.
    /// @param reasonCommitment Salted commitment over the reason, nonzero.
    /// @param officer `Restructure` approval from an Officer.
    function restructure(bytes32 loanId, uint8 newMonths, bytes32 reasonCommitment, SignedApproval calldata officer)
        external;

    /// @notice Declares a loan more than 90 days past due as defaulted. OPERATOR only.
    /// @dev Works while paused: it moves no funds.
    /// @param loanId Loan identifier.
    /// @param officer `MarkDefault` approval from an Officer.
    function markDefault(bytes32 loanId, SignedApproval calldata officer) external;

    /// @notice Writes off part of the principal of a defaulted loan. OPERATOR only.
    /// @dev Lowers the outstanding principal, and therefore the pool value, without moving funds.
    ///      Works while paused.
    /// @param loanId Loan identifier.
    /// @param amount Principal to write off, in token units, up to the remaining principal.
    /// @param officer `WriteDown` approval from an Officer.
    function writeDown(bytes32 loanId, uint256 amount, SignedApproval calldata officer) external;

    /// @notice Reserves idle cash for a withdrawal to the cooperative's withdrawal account. OPERATOR only;
    ///         reverts while paused.
    /// @dev Needs one Manager and one Supervisor approval of `Withdraw` over subject `payoutRef` and
    ///      `keccak256(abi.encode(amount, withdrawalAccountRef))`. The request is bound to the withdrawal
    ///      account registered now and becomes executable after the `withdrawDelay` parameter.
    /// @param amount Amount to withdraw, in token units, nonzero and at most the idle cash.
    /// @param payoutRef Off-chain payout reference, nonzero and never used before in this pool; it is the request id.
    /// @param approvals Manager and Supervisor approvals, in that order.
    /// @return requestId Identifier of the request, equal to `payoutRef`.
    function requestWithdrawal(uint256 amount, bytes32 payoutRef, SignedApproval[] calldata approvals)
        external
        returns (bytes32 requestId);

    /// @notice Pays a pending withdrawal to the pool's off-ramp once its delay passed. OPERATOR only;
    ///         reverts while paused.
    /// @dev Reverts if the withdrawal account or the off-ramp changed since the request; the funds then
    ///      stay reserved until the request is cancelled. Pays the off-ramp registered at request time.
    /// @param requestId Identifier of the request.
    function executeWithdrawal(bytes32 requestId) external;

    /// @notice Cancels a pending withdrawal and releases its funds back to the idle cash. Anyone
    ///         can submit it; the registered signer's approval is the authorization, so the relayer cannot stall it.
    /// @dev Works while paused and after the delay, until the request is executed.
    /// @param requestId Identifier of the request.
    /// @param signer `CancelWithdrawal` approval over `requestId` from any registered signer.
    function cancelWithdrawal(bytes32 requestId, SignedApproval calldata signer) external;

    /// @notice A withdrawal request.
    /// @param requestId Identifier of the request.
    /// @return amount Amount reserved, in token units.
    /// @return accountRef Withdrawal account the request is bound to.
    /// @return executableAt First timestamp the request can be executed.
    /// @return state 0 none, 1 pending, 2 executed, 3 cancelled.
    function getWithdrawal(bytes32 requestId)
        external
        view
        returns (uint256 amount, bytes32 accountRef, uint256 executableAt, uint8 state);

    /// @notice Off-ramp a withdrawal request is bound to.
    /// @param requestId Identifier of the request.
    /// @return The off-ramp registered when the request was made; zero for an unknown request.
    function withdrawalOffRamp(bytes32 requestId) external view returns (address);

    /// @notice Days the oldest unpaid installment is overdue.
    /// @param loanId Loan identifier.
    /// @return Whole days past due; 0 unless the loan is {LoanStatus.Active} or {LoanStatus.Restructured}.
    function daysPastDue(bytes32 loanId) external view returns (uint256);

    /// @notice The loan record.
    /// @param loanId Loan identifier.
    /// @return The loan; status {LoanStatus.None} when it does not exist.
    function getLoan(bytes32 loanId) external view returns (Loan memory);
}
