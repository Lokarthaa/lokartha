// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IAttestationRegistry} from "./interfaces/IAttestationRegistry.sol";
import {ApproveInput, IKoperasiPool, Loan} from "./interfaces/IKoperasiPool.sol";
import {IKoperasiPoolFactory} from "./interfaces/IKoperasiPoolFactory.sol";
import {IPoolGovernance} from "./interfaces/IPoolGovernance.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {LoanMath} from "./libraries/LoanMath.sol";
import {
    Action,
    Grade,
    Limits,
    LoanStatus,
    MintKind,
    PoolParams,
    Roles,
    Score,
    SignedApproval,
    SignerRole
} from "./types/LokarthaTypes.sol";

/// @dev Lifecycle of a cash withdrawal; `None` means the request id was never used.
enum WithdrawalState {
    None,
    Pending,
    Executed,
    Cancelled
}

/// @dev A cash withdrawal request. `accountRef` and `offRamp` are the withdrawal account and off-ramp registered
///      at request time.
struct Withdrawal {
    uint256 amount;
    bytes32 accountRef;
    uint256 executableAt;
    address offRamp;
    WithdrawalState state;
}

/// @title KoperasiPool
/// @notice Lending pool of one koperasi. Deposits arrive only as bridge mints into this contract;
///         the pool tracks cash and loans with stored counters, never from the token balance.
/// @dev Deployed once as an implementation and cloned (EIP-1167) per koperasi. Uses transient-storage
///      reentrancy protection because the constructor-based guard would not initialize a clone's storage.
contract KoperasiPool is IKoperasiPool, Initializable, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    IKoperasiPoolFactory private _factory;
    IPoolGovernance private _governance;
    IERC20 private _token;
    bytes32 private _koperasiRef;
    address private _feeRecipient;

    bool private _paused;
    uint256 private _idleCash;
    uint256 private _outstandingPrincipal;
    uint256 private _pendingWithdrawals;

    mapping(bytes32 loanId => Loan) private _loans;
    mapping(bytes32 requestId => Withdrawal) private _withdrawals;

    /// @notice A deposit was credited to the pool.
    /// @param amount Amount credited, in token units.
    /// @param ref Single-use bridge reference of the deposit.
    event Funded(uint256 amount, bytes32 indexed ref);
    /// @notice The pool was paused by its own flag.
    /// @param by The pauser.
    event PoolPaused(address indexed by);
    /// @notice The pool's own pause flag was cleared.
    /// @param by The admin.
    event PoolUnpaused(address indexed by);

    /// @notice A loan application was registered.
    /// @param loanId Loan identifier (the application reference).
    /// @param applicationCommitment Salted commitment over the application.
    /// @param consentCommitment Salted commitment over the borrower consent.
    event LoanSubmitted(bytes32 indexed loanId, bytes32 applicationCommitment, bytes32 consentCommitment);
    /// @notice An Officer started reviewing a loan.
    /// @param loanId Loan identifier.
    event ReviewStarted(bytes32 indexed loanId);
    /// @notice A loan was approved.
    /// @param loanId Loan identifier.
    /// @param principal Approved principal, in token units.
    /// @param termMonths Number of monthly installments.
    /// @param aprBps Effective annual rate fixed for this loan, in basis points.
    /// @param isOverride Whether the principal exceeds the scored recommended limit.
    event LoanApproved(bytes32 indexed loanId, uint256 principal, uint8 termMonths, uint16 aprBps, bool isOverride);
    /// @notice A loan was rejected.
    /// @param loanId Loan identifier.
    /// @param decisionCommitment Salted commitment over the decision record.
    event LoanRejected(bytes32 indexed loanId, bytes32 decisionCommitment);
    /// @notice An Officer asked for the borrower data to be verified again.
    /// @param loanId Loan identifier.
    /// @param reasonCommitment Salted commitment over the reason.
    event ReverificationRequested(bytes32 indexed loanId, bytes32 reasonCommitment);
    /// @notice The borrower's confirmation of the terms was recorded.
    /// @param loanId Loan identifier.
    /// @param termsCommitment Salted commitment over the confirmed terms.
    event TermsConfirmed(bytes32 indexed loanId, bytes32 termsCommitment);
    /// @notice An approved loan was cancelled before disbursement.
    /// @param loanId Loan identifier.
    event LoanCancelled(bytes32 indexed loanId);
    /// @notice A loan was disbursed to the off-ramp.
    /// @param loanId Loan identifier.
    /// @param principal Principal sent, in token units.
    /// @param totalDue Principal plus interest over the schedule, in token units.
    /// @param offRampRef Off-chain payout reference.
    event LoanDisbursed(bytes32 indexed loanId, uint256 principal, uint256 totalDue, bytes32 offRampRef);
    /// @notice A repayment was credited to a loan.
    /// @dev For a defaulted or written-off loan `interestPart` is the surplus beyond the principal (a recovery).
    /// @param loanId Loan identifier.
    /// @param amount Amount repaid, in token units.
    /// @param principalPart Part that reduced the outstanding principal.
    /// @param interestPart Part that is interest, or recovery for a defaulted loan.
    /// @param fee Service fee sent to the fee recipient, taken from the interest part.
    /// @param paymentRef Single-use bridge reference of the payment.
    event LoanRepaid(
        bytes32 indexed loanId,
        uint256 amount,
        uint256 principalPart,
        uint256 interestPart,
        uint256 fee,
        bytes32 paymentRef
    );
    /// @notice A loan was repaid in full.
    /// @param loanId Loan identifier.
    event LoanFullyRepaid(bytes32 indexed loanId);
    /// @notice A late loan received a new schedule.
    /// @param loanId Loan identifier.
    /// @param newMonths Number of monthly installments of the new schedule.
    /// @param scheduleDue Amount due over the new schedule, in token units.
    /// @param reasonCommitment Salted commitment over the reason.
    event LoanRestructured(bytes32 indexed loanId, uint8 newMonths, uint256 scheduleDue, bytes32 reasonCommitment);
    /// @notice A loan was declared defaulted.
    /// @param loanId Loan identifier.
    /// @param daysPastDue Days past due at the time.
    event LoanDefaulted(bytes32 indexed loanId, uint256 daysPastDue);
    /// @notice Principal of a defaulted loan was written off.
    /// @param loanId Loan identifier.
    /// @param amount Principal written off, in token units.
    /// @param remainingPrincipal Principal still outstanding on the loan after the write-down.
    event LoanWrittenDown(bytes32 indexed loanId, uint256 amount, uint256 remainingPrincipal);

    /// @notice A cash withdrawal was requested and its funds reserved.
    /// @param requestId Withdrawal identifier (the payout reference).
    /// @param amount Amount reserved, in token units.
    /// @param accountRef Withdrawal account the funds are bound to.
    /// @param executableAt First timestamp the withdrawal can be executed.
    event WithdrawalRequested(bytes32 indexed requestId, uint256 amount, bytes32 accountRef, uint256 executableAt);
    /// @notice A cash withdrawal was paid out to the off-ramp.
    /// @param requestId Withdrawal identifier.
    /// @param amount Amount sent, in token units.
    /// @param offRamp Off-ramp that received the funds.
    event WithdrawalExecuted(bytes32 indexed requestId, uint256 amount, address offRamp);
    /// @notice A pending cash withdrawal was cancelled and its funds released.
    /// @param requestId Withdrawal identifier.
    /// @param signer The registered signer whose approval cancelled the request.
    event WithdrawalCancelled(bytes32 indexed requestId, address signer);

    /// @notice An address argument is zero.
    error ZeroAddress();
    /// @notice The caller is not the pool token.
    error NotToken();
    /// @notice The caller does not hold the PAUSER role.
    error NotPauser();
    /// @notice The caller does not hold the ADMIN role.
    error NotAdmin();
    /// @notice A deposit must not reference a loan.
    error DepositHasLoanId();
    /// @notice The caller does not hold the OPERATOR role.
    error NotOperator();
    /// @notice The pool or the whole system is paused.
    error Paused();
    /// @notice The loan is not in a status that allows this action.
    /// @param current The status the loan is in.
    error InvalidStatus(LoanStatus current);
    /// @notice A commitment argument is zero.
    error ZeroCommitment();
    /// @notice The score was issued for another application.
    error ScoreApplicationMismatch();
    /// @notice Grade D loans cannot be approved.
    error GradeDeclined();
    /// @notice The attestation ids do not hash to the score's `attestationsHash`.
    error AttestationsHashMismatch();
    /// @notice An approval needs at least one attestation.
    error NoAttestations();
    /// @notice The attestation is unknown, expired or belongs to another application.
    /// @param id The attestation id.
    error AttestationInvalid(bytes32 id);
    /// @notice The term is outside 3 to 36 months.
    error InvalidTermMonths();
    /// @notice The principal is outside Rp2 million to Rp25 million.
    error PrincipalOutOfRange();
    /// @notice The principal exceeds the recommended limit by more than the override allowance.
    error ExceedsOverrideLimit();
    /// @notice The principal exceeds the share of the pool value one loan may take.
    error ExceedsPoolLimit();
    /// @notice The approval is older than {Limits.APPROVAL_TTL}; the loan must be approved again.
    /// @param approvedAt When the loan was approved.
    error ApprovalExpired(uint256 approvedAt);
    /// @notice The principal exceeds the share of the pool value one loan may take, at disbursement time.
    error LoanExceedsPoolShare();
    /// @notice The borrower's terms were already confirmed.
    error TermsAlreadyConfirmed();
    /// @notice The borrower's terms are not confirmed yet.
    error TermsNotConfirmed();
    /// @notice The pool does not hold enough idle cash for the principal.
    error InsufficientIdleCash();
    /// @notice The loan does not exist in this pool.
    error UnknownLoan();
    /// @notice An amount argument is zero.
    error ZeroAmount();
    /// @notice The repayment is larger than what is still owed.
    /// @param amount The amount paid.
    /// @param remainingDue What is still owed on the loan.
    error RepaymentExceedsDue(uint256 amount, uint256 remainingDue);
    /// @notice Restructuring needs the loan to be 1 to 90 days past due.
    /// @param pastDueDays Days past due now.
    error RestructureNotAllowed(uint256 pastDueDays);
    /// @notice A loan can be restructured at most twice.
    error RestructureLimitReached();
    /// @notice A loan defaults only after more than 90 days past due.
    /// @param pastDueDays Days past due now.
    error DefaultNotReached(uint256 pastDueDays);
    /// @notice The write-down is larger than the principal still outstanding on the loan.
    /// @param amount The amount to write down.
    /// @param remainingPrincipal Principal still outstanding on the loan.
    error WriteDownExceedsPrincipal(uint256 amount, uint256 remainingPrincipal);
    /// @notice A payout reference must not be zero.
    error ZeroPayoutRef();
    /// @notice The payout reference was already used by a withdrawal request of this pool.
    error PayoutRefAlreadyUsed();
    /// @notice The withdrawal is not pending.
    /// @param current Current state of the request: 0 none, 1 pending, 2 executed, 3 cancelled.
    error WithdrawalNotPending(WithdrawalState current);
    /// @notice The withdrawal delay has not elapsed.
    /// @param executableAt First timestamp the withdrawal can be executed.
    error WithdrawalNotReady(uint256 executableAt);
    /// @notice The withdrawal account changed since the request; cancel the request and ask again.
    error WithdrawalAccountChanged();
    /// @notice The off-ramp changed since the request; cancel the request and ask again.
    error WithdrawalOffRampChanged();

    modifier onlyOperator() {
        _requireOperator();
        _;
    }

    modifier whenNotPaused() {
        if (paused()) revert Paused();
        _;
    }

    constructor() {
        _disableInitializers();
    }

    /// @notice Set up a cloned pool.
    /// @param factory_ Factory that deployed the pool; source of roles and the global pause flag.
    /// @param governance_ Governance clone of this pool.
    /// @param token_ The MockIDRX token.
    /// @param koperasiRef_ Opaque reference of the koperasi.
    /// @param feeRecipient_ Recipient of service fees.
    function initialize(
        IKoperasiPoolFactory factory_,
        IPoolGovernance governance_,
        IERC20 token_,
        bytes32 koperasiRef_,
        address feeRecipient_
    ) external initializer {
        if (
            address(factory_) == address(0) || address(governance_) == address(0) || address(token_) == address(0)
                || feeRecipient_ == address(0)
        ) revert ZeroAddress();
        _factory = factory_;
        _governance = governance_;
        _token = token_;
        _koperasiRef = koperasiRef_;
        _feeRecipient = feeRecipient_;
    }

    /// @inheritdoc IKoperasiPool
    /// @dev Token only. Works while paused: the money is already in escrow.
    function onMint(uint256 amount, MintKind kind, bytes32 ref, bytes32 loanId) external nonReentrant {
        if (msg.sender != address(_token)) revert NotToken();
        if (kind == MintKind.Repayment) {
            _repay(loanId, amount, ref);
            return;
        }
        if (loanId != bytes32(0)) revert DepositHasLoanId();

        _idleCash += amount;
        emit Funded(amount, ref);
    }

    /// @inheritdoc IKoperasiPool
    function submit(bytes32 applicationRef, bytes32 applicationCommitment, bytes32 consentCommitment)
        external
        nonReentrant
        onlyOperator
        whenNotPaused
    {
        if (applicationCommitment == bytes32(0) || consentCommitment == bytes32(0)) revert ZeroCommitment();
        // The factory is this pool's own trusted deployer; submit is nonReentrant.
        // slither-disable-next-line reentrancy-no-eth
        _factory.consumeLoanId(applicationRef);

        Loan storage loan = _loans[applicationRef];
        loan.status = LoanStatus.Submitted;
        loan.applicationCommitment = applicationCommitment;
        loan.consentCommitment = consentCommitment;
        // forge-lint: disable-next-line(reentrancy-events)
        emit LoanSubmitted(applicationRef, applicationCommitment, consentCommitment);
    }

    /// @inheritdoc IKoperasiPool
    function startReview(bytes32 loanId, SignedApproval calldata officer)
        external
        nonReentrant
        onlyOperator
        whenNotPaused
    {
        Loan storage loan = _loans[loanId];
        _requireStatus(loan, LoanStatus.Submitted);
        _verifyOfficer(Action.StartReview, loanId, bytes32(0), officer);

        loan.status = LoanStatus.UnderReview;
        // forge-lint: disable-next-line(reentrancy-events)
        emit ReviewStarted(loanId);
    }

    /// @inheritdoc IKoperasiPool
    /// @dev Order: status, scorer signature (burns the nonce), score and attestation checks, signer approvals.
    ///      The approvals bind the score digest, so the signers approve this exact score.
    function approve(
        bytes32 loanId,
        ApproveInput calldata input,
        Score calldata score,
        bytes calldata scoreSig,
        bytes32[] calldata attestationIds,
        SignedApproval[] calldata approvals
    ) external nonReentrant onlyOperator whenNotPaused {
        Loan storage loan = _loans[loanId];
        _requireStatus(loan, LoanStatus.UnderReview);
        if (input.decisionCommitment == bytes32(0)) revert ZeroCommitment();

        // The factory is this pool's own trusted deployer; approve is nonReentrant.
        // slither-disable-next-line reentrancy-no-eth
        bytes32 scoreDigest = _factory.consumeScore(score, scoreSig);
        PoolParams memory params = _governance.getParams();
        _checkScore(loanId, score, attestationIds);
        _checkTerms(input, score.recommendedLimit, params);
        _verifyApproval(loanId, input, scoreDigest, approvals, params.singleApprovalLimit);

        uint16 aprBps = params.aprBps[uint8(score.grade)];
        bool isOverride = input.principal > score.recommendedLimit;
        loan.status = LoanStatus.Approved;
        loan.grade = score.grade;
        loan.termMonths = input.termMonths;
        loan.aprBps = aprBps;
        loan.featureCommitment = score.featureCommitment;
        loan.attestationsHash = score.attestationsHash;
        loan.decisionCommitment = input.decisionCommitment;
        loan.recommendedLimit = score.recommendedLimit;
        loan.principal = input.principal;
        loan.approvedAt = block.timestamp;
        // forge-lint: disable-next-line(reentrancy-events)
        emit LoanApproved(loanId, input.principal, input.termMonths, aprBps, isOverride);
    }

    /// @inheritdoc IKoperasiPool
    function reject(bytes32 loanId, bytes32 decisionCommitment, SignedApproval calldata officer)
        external
        nonReentrant
        onlyOperator
    {
        Loan storage loan = _loans[loanId];
        LoanStatus status = loan.status;
        if (status != LoanStatus.Submitted && status != LoanStatus.UnderReview) revert InvalidStatus(status);
        if (decisionCommitment == bytes32(0)) revert ZeroCommitment();
        _verifyOfficer(Action.Reject, loanId, keccak256(abi.encode(decisionCommitment)), officer);

        loan.status = LoanStatus.Rejected;
        // forge-lint: disable-next-line(reentrancy-events)
        emit LoanRejected(loanId, decisionCommitment);
    }

    /// @inheritdoc IKoperasiPool
    function requestReverification(bytes32 loanId, bytes32 reasonCommitment, SignedApproval calldata officer)
        external
        nonReentrant
        onlyOperator
    {
        _requireStatus(_loans[loanId], LoanStatus.UnderReview);
        if (reasonCommitment == bytes32(0)) revert ZeroCommitment();
        _verifyOfficer(Action.Reverify, loanId, keccak256(abi.encode(reasonCommitment)), officer);

        // forge-lint: disable-next-line(reentrancy-events)
        emit ReverificationRequested(loanId, reasonCommitment);
    }

    /// @inheritdoc IKoperasiPool
    function confirmTerms(bytes32 loanId, bytes32 termsCommitment) external onlyOperator {
        Loan storage loan = _loans[loanId];
        _requireStatus(loan, LoanStatus.Approved);
        if (termsCommitment == bytes32(0)) revert ZeroCommitment();
        if (loan.termsCommitment != bytes32(0)) revert TermsAlreadyConfirmed();

        loan.termsCommitment = termsCommitment;
        emit TermsConfirmed(loanId, termsCommitment);
    }

    /// @inheritdoc IKoperasiPool
    function cancel(bytes32 loanId, SignedApproval calldata officer) external nonReentrant onlyOperator {
        Loan storage loan = _loans[loanId];
        _requireStatus(loan, LoanStatus.Approved);
        _verifyOfficer(Action.Cancel, loanId, bytes32(0), officer);

        loan.status = LoanStatus.Cancelled;
        // forge-lint: disable-next-line(reentrancy-events)
        emit LoanCancelled(loanId);
    }

    /// @inheritdoc IKoperasiPool
    /// @dev The installment follows the effective (annuity) schedule of {LoanMath}. The approval must be at most
    ///      {Limits.APPROVAL_TTL} old, and the principal must still fit the concentration limit against the pool
    ///      value and parameters of now, because either may have changed since approval.
    function disburse(bytes32 loanId, bytes32 offRampRef) external nonReentrant onlyOperator whenNotPaused {
        Loan storage loan = _loans[loanId];
        _requireStatus(loan, LoanStatus.Approved);
        uint256 approvedAt = loan.approvedAt;
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp > approvedAt + Limits.APPROVAL_TTL) revert ApprovalExpired(approvedAt);
        if (loan.termsCommitment == bytes32(0)) revert TermsNotConfirmed();
        uint256 principal = loan.principal;
        if (_idleCash < principal) revert InsufficientIdleCash();
        // Both sides scaled by BPS so no division rounds in the borrower's favour.
        if (principal * Limits.BPS > poolValue() * _governance.getParams().maxLoanBps) revert LoanExceedsPoolShare();

        uint8 termMonths = loan.termMonths;
        uint256 installment = LoanMath.monthlyInstallment(principal, loan.aprBps, termMonths);
        uint256 totalDue = installment * termMonths;

        loan.status = LoanStatus.Active;
        loan.monthlyInstallment = installment;
        loan.totalDue = totalDue;
        loan.totalInterest = totalDue - principal;
        loan.disbursedAt = block.timestamp;
        loan.scheduleStart = block.timestamp;
        loan.scheduleMonths = termMonths;
        loan.scheduleDue = totalDue;
        _idleCash -= principal;
        _outstandingPrincipal += principal;
        // forge-lint: disable-next-line(reentrancy-events)
        emit LoanDisbursed(loanId, principal, totalDue, offRampRef);

        _token.safeTransfer(_governance.offRamp(), principal);
    }

    /// @inheritdoc IKoperasiPool
    function restructure(bytes32 loanId, uint8 newMonths, bytes32 reasonCommitment, SignedApproval calldata officer)
        external
        nonReentrant
        onlyOperator
    {
        Loan storage loan = _loans[loanId];
        LoanStatus status = loan.status;
        if (status != LoanStatus.Active && status != LoanStatus.Restructured) revert InvalidStatus(status);
        if (newMonths < Limits.MIN_MONTHS || newMonths > Limits.MAX_MONTHS) revert InvalidTermMonths();
        if (reasonCommitment == bytes32(0)) revert ZeroCommitment();
        if (loan.restructureCount >= Limits.MAX_RESTRUCTURES) revert RestructureLimitReached();
        uint256 pastDue = _daysPastDue(loan);
        // Day-scale window; validator timestamp drift is irrelevant. Restructuring needs at least one day past due,
        // so the exact zero check is the rule rather than a precision hazard.
        // slither-disable-start incorrect-equality
        // forge-lint: disable-next-line(block-timestamp)
        if (pastDue == 0 || pastDue > Limits.DEFAULT_AFTER_DAYS) revert RestructureNotAllowed(pastDue);
        // slither-disable-end incorrect-equality
        _verifyOfficer(Action.Restructure, loanId, keccak256(abi.encode(newMonths, reasonCommitment)), officer);

        uint256 scheduleDue = loan.totalDue - loan.paid;
        loan.status = LoanStatus.Restructured;
        loan.restructureCount += 1;
        loan.scheduleStart = block.timestamp;
        loan.scheduleDue = scheduleDue;
        loan.scheduleMonths = newMonths;
        loan.paidSinceSchedule = 0;
        loan.monthlyInstallment = Math.ceilDiv(Math.ceilDiv(scheduleDue, newMonths), Limits.RUPIAH) * Limits.RUPIAH;
        // forge-lint: disable-next-line(reentrancy-events)
        emit LoanRestructured(loanId, newMonths, scheduleDue, reasonCommitment);
    }

    /// @inheritdoc IKoperasiPool
    function markDefault(bytes32 loanId, SignedApproval calldata officer) external nonReentrant onlyOperator {
        Loan storage loan = _loans[loanId];
        LoanStatus status = loan.status;
        if (status != LoanStatus.Active && status != LoanStatus.Restructured) revert InvalidStatus(status);
        uint256 pastDue = _daysPastDue(loan);
        // Day-scale window; validator timestamp drift is irrelevant.
        // forge-lint: disable-next-line(block-timestamp)
        if (pastDue <= Limits.DEFAULT_AFTER_DAYS) revert DefaultNotReached(pastDue);
        _verifyOfficer(Action.MarkDefault, loanId, bytes32(0), officer);

        loan.status = LoanStatus.Defaulted;
        // forge-lint: disable-next-line(reentrancy-events)
        emit LoanDefaulted(loanId, pastDue);
    }

    /// @inheritdoc IKoperasiPool
    function writeDown(bytes32 loanId, uint256 amount, SignedApproval calldata officer)
        external
        nonReentrant
        onlyOperator
    {
        Loan storage loan = _loans[loanId];
        LoanStatus status = loan.status;
        if (status != LoanStatus.Defaulted && status != LoanStatus.WrittenOff) revert InvalidStatus(status);
        if (amount == 0) revert ZeroAmount();
        uint256 remaining = _remainingPrincipal(loan);
        if (amount > remaining) revert WriteDownExceedsPrincipal(amount, remaining);
        _verifyOfficer(Action.WriteDown, loanId, keccak256(abi.encode(amount)), officer);

        loan.status = LoanStatus.WrittenOff;
        loan.writtenDown += amount;
        _outstandingPrincipal -= amount;
        // forge-lint: disable-next-line(reentrancy-events)
        emit LoanWrittenDown(loanId, amount, remaining - amount);
    }

    /// @inheritdoc IKoperasiPool
    function requestWithdrawal(uint256 amount, bytes32 payoutRef, SignedApproval[] calldata approvals)
        external
        nonReentrant
        onlyOperator
        whenNotPaused
        returns (bytes32 requestId)
    {
        if (payoutRef == bytes32(0)) revert ZeroPayoutRef();
        Withdrawal storage withdrawal = _withdrawals[payoutRef];
        if (withdrawal.state != WithdrawalState.None) revert PayoutRefAlreadyUsed();
        if (amount == 0) revert ZeroAmount();
        if (amount > _idleCash) revert InsufficientIdleCash();

        bytes32 accountRef = _governance.withdrawalAccountRef();
        SignerRole[] memory required = new SignerRole[](2);
        required[0] = SignerRole.Manager;
        required[1] = SignerRole.Supervisor;
        bytes32 paramsHash = keccak256(abi.encode(amount, accountRef));
        // Approvals are verified before any counter moves; governance is this pool's own trusted clone.
        // slither-disable-start reentrancy-no-eth
        // forge-lint: disable-next-line(reentrancy-no-eth)
        _governance.verifyApprovals(Action.Withdraw, payoutRef, paramsHash, approvals, required);
        // slither-disable-end reentrancy-no-eth

        uint256 executableAt = block.timestamp + _governance.getParams().withdrawDelay;
        withdrawal.amount = amount;
        withdrawal.accountRef = accountRef;
        withdrawal.executableAt = executableAt;
        withdrawal.offRamp = _governance.offRamp();
        withdrawal.state = WithdrawalState.Pending;
        _idleCash -= amount;
        _pendingWithdrawals += amount;
        // forge-lint: disable-next-line(reentrancy-events)
        emit WithdrawalRequested(payoutRef, amount, accountRef, executableAt);
        return payoutRef;
    }

    /// @inheritdoc IKoperasiPool
    function executeWithdrawal(bytes32 requestId) external nonReentrant onlyOperator whenNotPaused {
        Withdrawal storage withdrawal = _withdrawals[requestId];
        _requirePending(withdrawal);
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp < withdrawal.executableAt) revert WithdrawalNotReady(withdrawal.executableAt);
        if (withdrawal.accountRef != _governance.withdrawalAccountRef()) revert WithdrawalAccountChanged();

        address offRamp = withdrawal.offRamp;
        if (offRamp != _governance.offRamp()) revert WithdrawalOffRampChanged();

        uint256 amount = withdrawal.amount;
        withdrawal.state = WithdrawalState.Executed;
        _pendingWithdrawals -= amount;
        emit WithdrawalExecuted(requestId, amount, offRamp);

        _token.safeTransfer(offRamp, amount);
    }

    /// @inheritdoc IKoperasiPool
    function cancelWithdrawal(bytes32 requestId, SignedApproval calldata signer) external nonReentrant {
        Withdrawal storage withdrawal = _withdrawals[requestId];
        _requirePending(withdrawal);

        SignedApproval[] memory approvals = new SignedApproval[](1);
        approvals[0] = signer;
        SignerRole[] memory required = new SignerRole[](1);
        required[0] = SignerRole.None;
        // Governance is this pool's own trusted clone; cancelWithdrawal is nonReentrant.
        // slither-disable-next-line reentrancy-no-eth
        _governance.verifyApprovals(Action.CancelWithdrawal, requestId, bytes32(0), approvals, required);

        uint256 amount = withdrawal.amount;
        withdrawal.state = WithdrawalState.Cancelled;
        _pendingWithdrawals -= amount;
        _idleCash += amount;
        // forge-lint: disable-next-line(reentrancy-events)
        emit WithdrawalCancelled(requestId, signer.signer);
    }

    /// @inheritdoc IKoperasiPool
    function getWithdrawal(bytes32 requestId)
        external
        view
        returns (uint256 amount, bytes32 accountRef, uint256 executableAt, uint8 state)
    {
        Withdrawal storage withdrawal = _withdrawals[requestId];
        return (withdrawal.amount, withdrawal.accountRef, withdrawal.executableAt, uint8(withdrawal.state));
    }

    /// @inheritdoc IKoperasiPool
    function withdrawalOffRamp(bytes32 requestId) external view returns (address) {
        return _withdrawals[requestId].offRamp;
    }

    /// @inheritdoc IKoperasiPool
    function daysPastDue(bytes32 loanId) external view returns (uint256) {
        return _daysPastDue(_loans[loanId]);
    }

    /// @inheritdoc IKoperasiPool
    function getLoan(bytes32 loanId) external view returns (Loan memory) {
        return _loans[loanId];
    }

    /// @notice Pause this pool. PAUSER only.
    function pause() external {
        if (!_factory.hasRole(Roles.PAUSER, msg.sender)) revert NotPauser();
        _paused = true;
        emit PoolPaused(msg.sender);
    }

    /// @notice Clear this pool's own pause flag. ADMIN only. A global pause stays in force.
    function unpause() external {
        if (!_factory.hasRole(Roles.ADMIN, msg.sender)) revert NotAdmin();
        _paused = false;
        emit PoolUnpaused(msg.sender);
    }

    /// @inheritdoc IKoperasiPool
    function paused() public view returns (bool) {
        return _paused || _factory.globalPaused();
    }

    /// @inheritdoc IKoperasiPool
    function idleCash() external view returns (uint256) {
        return _idleCash;
    }

    /// @inheritdoc IKoperasiPool
    function outstandingPrincipal() external view returns (uint256) {
        return _outstandingPrincipal;
    }

    /// @inheritdoc IKoperasiPool
    function pendingWithdrawals() external view returns (uint256) {
        return _pendingWithdrawals;
    }

    /// @inheritdoc IKoperasiPool
    function poolValue() public view returns (uint256) {
        return _idleCash + _outstandingPrincipal;
    }

    /// @inheritdoc IKoperasiPool
    function feeRecipient() external view returns (address) {
        return _feeRecipient;
    }

    /// @inheritdoc IKoperasiPool
    function governance() external view returns (address) {
        return address(_governance);
    }

    /// @notice The factory that deployed this pool.
    /// @return The factory address.
    function factory() external view returns (address) {
        return address(_factory);
    }

    /// @notice The MockIDRX token held by this pool.
    /// @return The token address.
    function token() external view returns (address) {
        return address(_token);
    }

    /// @notice Opaque reference of the koperasi this pool belongs to.
    /// @return The koperasi reference.
    function koperasiRef() external view returns (bytes32) {
        return _koperasiRef;
    }

    function _requireOperator() private view {
        if (!_factory.hasRole(Roles.OPERATOR, msg.sender)) revert NotOperator();
    }

    function _daysPastDue(Loan storage loan) private view returns (uint256) {
        LoanStatus status = loan.status;
        if (status != LoanStatus.Active && status != LoanStatus.Restructured) return 0;
        return LoanMath.daysPastDue(
            loan.scheduleStart, loan.scheduleDue, loan.scheduleMonths, loan.paidSinceSchedule, block.timestamp
        );
    }

    function _remainingPrincipal(Loan storage loan) private view returns (uint256) {
        return loan.principal - loan.principalRepaid - loan.writtenDown;
    }

    /// @dev Credits a repayment already minted to the pool. Runs inside {onMint}, so it works while paused.
    ///      On a live loan the interest share (pro rata, rounded down) carries the service fee. A defaulted
    ///      or written-off loan applies money to the remaining principal first and takes no fee. The fee is
    ///      sent last, after every counter is updated.
    function _repay(bytes32 loanId, uint256 amount, bytes32 paymentRef) private {
        Loan storage loan = _loans[loanId];
        LoanStatus status = loan.status;
        if (status == LoanStatus.None) revert UnknownLoan();
        bool live = status == LoanStatus.Active || status == LoanStatus.Restructured;
        if (!live && status != LoanStatus.Defaulted && status != LoanStatus.WrittenOff) revert InvalidStatus(status);
        if (amount == 0) revert ZeroAmount();
        uint256 remainingDue = loan.totalDue - loan.paid;
        if (amount > remainingDue) revert RepaymentExceedsDue(amount, remainingDue);

        uint256 remainingPrincipal = _remainingPrincipal(loan);
        bool settles = live && amount == remainingDue;
        uint256 principalPart;
        uint256 interestPart;
        if (!live) {
            principalPart = Math.min(amount, remainingPrincipal);
            interestPart = amount - principalPart;
        } else if (settles) {
            principalPart = remainingPrincipal;
            interestPart = amount - principalPart;
        } else {
            interestPart = LoanMath.interestPart(amount, loan.totalInterest, loan.totalDue);
            principalPart = Math.min(amount - interestPart, remainingPrincipal);
            interestPart = amount - principalPart;
        }
        uint256 fee = live ? interestPart * _governance.getParams().serviceFeeBps / Limits.BPS : 0;

        loan.paid += amount;
        loan.paidSinceSchedule += amount;
        loan.principalRepaid += principalPart;
        _outstandingPrincipal -= principalPart;
        _idleCash += amount - fee;
        // forge-lint: disable-next-line(reentrancy-events)
        emit LoanRepaid(loanId, amount, principalPart, interestPart, fee, paymentRef);
        if (settles) {
            loan.status = LoanStatus.Repaid;
            // forge-lint: disable-next-line(reentrancy-events)
            emit LoanFullyRepaid(loanId);
        }

        if (fee != 0) _token.safeTransfer(_feeRecipient, fee);
    }

    function _requirePending(Withdrawal storage withdrawal) private view {
        WithdrawalState current = withdrawal.state;
        if (current != WithdrawalState.Pending) revert WithdrawalNotPending(current);
    }

    function _requireStatus(Loan storage loan, LoanStatus expected) private view {
        LoanStatus current = loan.status;
        if (current != expected) revert InvalidStatus(current);
    }

    /// @dev Verifies a single Officer approval of `action` on `loanId`.
    function _verifyOfficer(Action action, bytes32 loanId, bytes32 paramsHash, SignedApproval calldata officer)
        private
    {
        SignedApproval[] memory approvals = new SignedApproval[](1);
        approvals[0] = officer;
        SignerRole[] memory required = new SignerRole[](1);
        required[0] = SignerRole.Officer;
        // Governance is this pool's own trusted clone; every caller is also nonReentrant.
        // slither-disable-next-line reentrancy-no-eth
        _governance.verifyApprovals(action, loanId, paramsHash, approvals, required);
    }

    /// @dev Score belongs to this application, is not grade D, and its attestations are the signed set and fresh.
    function _checkScore(bytes32 loanId, Score calldata score, bytes32[] calldata attestationIds) private view {
        if (score.applicationRef != loanId) revert ScoreApplicationMismatch();
        if (score.grade == Grade.D) revert GradeDeclined();
        uint256 count = attestationIds.length;
        if (count == 0) revert NoAttestations();
        if (keccak256(abi.encodePacked(attestationIds)) != score.attestationsHash) revert AttestationsHashMismatch();

        // The set is bounded by what the scorer signed in `attestationsHash`.
        IAttestationRegistry registry = IAttestationRegistry(_factory.attestations());
        for (uint256 i = 0; i < count; ++i) {
            // forge-lint: disable-next-line(calls-loop, require-revert-in-loop)
            if (!registry.isValidFor(attestationIds[i], loanId)) revert AttestationInvalid(attestationIds[i]);
        }
    }

    /// @dev Term and principal bounds, the override allowance and the share of the pool value.
    function _checkTerms(ApproveInput calldata input, uint256 recommendedLimit, PoolParams memory params) private view {
        if (input.termMonths < Limits.MIN_MONTHS || input.termMonths > Limits.MAX_MONTHS) revert InvalidTermMonths();
        uint256 principal = input.principal;
        if (principal < Limits.MIN_PRINCIPAL || principal > Limits.MAX_PRINCIPAL) revert PrincipalOutOfRange();
        if (principal > recommendedLimit * params.maxOverrideBps / Limits.BPS) revert ExceedsOverrideLimit();
        if (principal > poolValue() * params.maxLoanBps / Limits.BPS) revert ExceedsPoolLimit();
    }

    /// @dev An Officer approval, plus a Manager approval above the single-approval limit.
    function _verifyApproval(
        bytes32 loanId,
        ApproveInput calldata input,
        bytes32 scoreDigest,
        SignedApproval[] calldata approvals,
        uint256 singleApprovalLimit
    ) private {
        SignerRole[] memory required = new SignerRole[](input.principal > singleApprovalLimit ? 2 : 1);
        required[0] = SignerRole.Officer;
        if (required.length == 2) required[1] = SignerRole.Manager;
        bytes32 paramsHash =
            keccak256(abi.encode(input.principal, input.termMonths, input.decisionCommitment, scoreDigest));
        // Governance is this pool's own trusted clone; every caller is also nonReentrant.
        // slither-disable-next-line reentrancy-no-eth
        _governance.verifyApprovals(Action.Approve, loanId, paramsHash, approvals, required);
    }
}
