// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IAttestationRegistry} from "./interfaces/IAttestationRegistry.sol";
import {Authorization, IERC3009} from "./interfaces/IERC3009.sol";
import {IRoleRegistry} from "./interfaces/IRoleRegistry.sol";
import {LoanMath} from "./libraries/LoanMath.sol";
import {Limits, Roles} from "./types/LokarthaTypes.sol";

/// @title DirectLoanBook
/// @notice Level 1 direct loans (PRD 6.1): a borrower asks, many lenders fund part of it, the money is paid
///         out when it is full, repayments are split between the lenders by share, and a loan more than 90
///         days late is marked in default. There is no koperasi and no pool; this contract only keeps the
///         record of who owes whom and holds the tokens in between.
/// @dev Amounts are token units (MockIDRX: 1 Rupiah = 100 units). The borrower's score is decided off-chain;
///      the contract bounds the request (see {create}) and does not trust the operator beyond that. The yearly
///      rate is not set by the operator: the first lender to fund names it (7,5% to 12%), the total due follows
///      from it by the monthly annuity of {LoanMath}, and every later lender must join at that rate.
///      Lenders are paid first, up to everything the schedule owes them; the platform's part of the interest
///      is paid last, from what is repaid above that. A late fee is charged and kept off-chain.
///      Rounding: each lender's claim is rounded down, so up to one unit per lender stays in the contract.
contract DirectLoanBook is ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @notice Where a loan stands.
    enum Status {
        None,
        Open,
        Active,
        Repaid,
        Cancelled,
        Defaulted
    }

    /// @notice One loan.
    struct Loan {
        address borrower;
        Status status;
        uint8 termMonths;
        /// @dev Yearly rate in basis points; 0 until the first funding sets it.
        uint16 aprBps;
        /// @dev Last second lenders may fund.
        uint64 fundingEnds;
        /// @dev When it was paid out; the monthly schedule counts from here.
        uint64 startedAt;
        uint256 principal;
        uint256 funded;
        /// @dev Principal plus interest, from the monthly annuity at the rate the first lender set; 0 until then.
        uint256 totalDue;
        uint256 repaid;
        /// @dev The score attestation this request was opened on, see {create}.
        bytes32 attestationId;
    }

    /// @notice A request waits this long for lenders (PRD 6.3).
    uint256 public constant FUNDING_WINDOW = 7 days;
    /// @notice Smallest share of a loan one lender can take, Rp100.000, unless it is what is left.
    uint256 public constant MIN_CONTRIBUTION = 100_000 * Limits.RUPIAH;
    /// @notice The platform's part of the borrower's yearly rate, in basis points (PRD v3 5.2).
    uint256 public constant PLATFORM_FEE_BPS = 150;
    /// @notice Tag of a signed funding, part of its EIP-3009 nonce (see {fundNonce}).
    bytes32 public constant FUND_INTENT = keccak256("Lokartha.DirectLoanBook.fund");
    /// @notice Tag of a signed repayment, part of its EIP-3009 nonce (see {intentNonce}).
    bytes32 public constant REPAY_INTENT = keccak256("Lokartha.DirectLoanBook.repay");

    /// @notice Token loans are paid in.
    IERC20 public immutable asset;
    /// @notice Provides the OPERATOR role.
    IRoleRegistry public immutable roles;
    /// @notice Receives the platform's part of the interest.
    address public immutable feeRecipient;
    /// @notice Holds the signed score commitments a request must be opened on.
    IAttestationRegistry public immutable attestations;

    mapping(bytes32 id => Loan) private _loans;
    /// @notice What a lender put into a loan.
    mapping(bytes32 id => mapping(address lender => uint256)) public shareOf;
    /// @notice What a lender already took out of a loan's repayments.
    mapping(bytes32 id => mapping(address lender => uint256)) public claimedBy;
    /// @notice What the platform already took out of a loan's repayments.
    mapping(bytes32 id => uint256) public platformClaimed;

    /// @notice A zero address was given.
    error ZeroAddress();
    /// @notice The caller does not hold the OPERATOR role.
    error NotOperator();
    /// @notice A loan with this id already exists.
    error LoanExists();
    /// @notice No loan has this id.
    error NoSuchLoan();
    /// @notice The loan is not in a state that allows this.
    error WrongStatus(Status status);
    /// @notice Principal or total due is out of range or not a whole number of Rupiah.
    error InvalidAmount();
    /// @notice The borrower cannot fund their own loan.
    error SelfFunding();
    /// @notice The funding window has closed.
    error FundingClosed();
    /// @notice The funding window is still open.
    error FundingStillOpen();
    /// @notice A share is below the minimum and is not what is left.
    error BelowMinimum();
    /// @notice The amount is larger than what is left to fund or to repay.
    error ExceedsRemaining();
    /// @notice Only the borrower or an operator may do this.
    error NotAllowed();
    /// @notice Nothing to take.
    error NothingToClaim();
    /// @notice The loan is not more than 90 days late.
    error NotInDefault();
    /// @notice The score attestation is missing, expired, or belongs to another request.
    error NoAttestation();
    /// @notice The loan already has a rate, set by its first lender, and this funding names another.
    error RateMismatch();

    /// @notice A request was opened to lenders. It has no rate yet: see {RateSet}.
    event LoanCreated(
        bytes32 indexed id, address indexed borrower, uint256 principal, uint8 termMonths, uint64 fundingEnds
    );
    /// @notice The first lender set the loan's rate, which fixed what the borrower owes.
    event RateSet(bytes32 indexed id, address indexed lender, uint16 aprBps, uint256 totalDue);
    /// @notice A lender funded part of a loan.
    event Funded(bytes32 indexed id, address indexed lender, uint256 amount, uint256 funded);
    /// @notice The loan is full and the principal was paid to the borrower.
    event Activated(bytes32 indexed id, address indexed borrower, uint256 principal);
    /// @notice The loan was cancelled or ran out of time; lenders can take their money back.
    event Cancelled(bytes32 indexed id);
    /// @notice A lender took their money back from a cancelled loan.
    event Refunded(bytes32 indexed id, address indexed lender, uint256 amount);
    /// @notice The borrower, or someone for them, paid part of the loan.
    event Repaid(bytes32 indexed id, address indexed payer, uint256 amount, uint256 repaid);
    /// @notice Everything scheduled was repaid.
    event Closed(bytes32 indexed id);
    /// @notice A lender took what they are owed so far.
    event Claimed(bytes32 indexed id, address indexed lender, uint256 amount);
    /// @notice The platform took its part of the interest.
    event PlatformClaimed(bytes32 indexed id, address indexed to, uint256 amount);
    /// @notice The loan was marked in default.
    event Defaulted(bytes32 indexed id, uint256 repaid, uint256 totalDue);

    /// @param asset_ Token loans are paid in.
    /// @param roles_ Registry that says who is an operator.
    /// @param feeRecipient_ Receives the platform's part of the interest.
    /// @param attestations_ Registry of the signed score commitments.
    constructor(IERC20 asset_, IRoleRegistry roles_, address feeRecipient_, IAttestationRegistry attestations_) {
        if (
            address(asset_) == address(0) || address(roles_) == address(0) || feeRecipient_ == address(0)
                || address(attestations_) == address(0)
        ) {
            revert ZeroAddress();
        }
        asset = asset_;
        roles = roles_;
        feeRecipient = feeRecipient_;
        attestations = attestations_;
    }

    // ------------------------------------------------------------------ opening

    /// @notice Opens a scored request to lenders. OPERATOR only.
    /// @dev The request has no rate: the first lender names it in {fund}. The term must work at the highest
    ///      rate, which {LoanMath} checks.
    /// @param id Reference of the request, the same as in the database.
    /// @param borrower Receives the principal once the loan is full.
    /// @param principal Amount asked, Rp2 million to Rp25 million.
    /// @param termMonths Number of monthly installments, 3 to 36.
    /// @param attestationId A fresh attestation, recorded for this `id` as its application reference, whose
    ///        commitment covers the score, grade, rules version and proof claim id (no personal data).
    function create(bytes32 id, address borrower, uint256 principal, uint8 termMonths, bytes32 attestationId) external {
        if (!roles.hasRole(Roles.OPERATOR, msg.sender)) revert NotOperator();
        if (borrower == address(0)) revert ZeroAddress();
        if (_loans[id].status != Status.None) revert LoanExists();
        if (!attestations.isValidFor(attestationId, id)) revert NoAttestation();
        if (principal < Limits.MIN_PRINCIPAL || principal > Limits.MAX_PRINCIPAL || principal % Limits.RUPIAH != 0) {
            revert InvalidAmount();
        }
        // Only the revert matters: a term outside 3 to 36 months. The highest rate costs the most.
        // slither-disable-next-line unused-return
        LoanMath.monthlyInstallment(principal, Limits.MAX_APR_BPS, termMonths);

        // forge-lint: disable-next-line(unsafe-typecast)
        uint64 fundingEnds = uint64(block.timestamp + FUNDING_WINDOW);
        _loans[id] = Loan({
            borrower: borrower,
            status: Status.Open,
            termMonths: termMonths,
            aprBps: 0,
            fundingEnds: fundingEnds,
            startedAt: 0,
            principal: principal,
            funded: 0,
            totalDue: 0,
            repaid: 0,
            attestationId: attestationId
        });
        // The only external calls before this are views on the role registry and the attestation registry.
        // forge-lint: disable-next-line(reentrancy-events)
        emit LoanCreated(id, borrower, principal, termMonths, fundingEnds);
    }

    // ------------------------------------------------------------------ funding

    /// @notice Puts `amount` of the caller's tokens into an open loan. When the loan is full the principal is
    ///         paid to the borrower. The caller must have approved this contract for `amount`.
    /// @dev The first funding of a loan sets its yearly rate to `aprBps`; every later one must name the same.
    /// @param id Loan to fund.
    /// @param amount At least {MIN_CONTRIBUTION}, unless it is exactly what is left; never more than is left.
    /// @param aprBps Yearly rate the lender lends at, 750 to 1200 for the first lender, and equal to the
    ///        loan's rate for everyone after.
    function fund(bytes32 id, uint256 amount, uint16 aprBps) external nonReentrant {
        bool full = _recordFunding(id, msg.sender, amount, aprBps);
        asset.safeTransferFrom(msg.sender, address(this), amount);
        _activateIfFull(id, full);
    }

    /// @notice {fund} for `lender`, paid by their signed EIP-3009 transfer to this contract. Anyone may send it
    ///         (Lokartha's relayer), so the lender needs no gas. The transfer's nonce must be
    ///         `fundNonce(id, aprBps, salt)`: a signature for one loan cannot fund another, or repay one, and one
    ///         made for a rate cannot be sent with another.
    /// @param id Loan to fund.
    /// @param lender Wallet that signed and is credited with the share.
    /// @param amount As for {fund}.
    /// @param aprBps As for {fund}; it is part of the signed nonce.
    /// @param auth The lender's signed transfer.
    function fundWithAuthorization(
        bytes32 id,
        address lender,
        uint256 amount,
        uint16 aprBps,
        Authorization calldata auth
    ) external nonReentrant {
        bool full = _recordFunding(id, lender, amount, aprBps);
        _pull(lender, amount, fundNonce(id, aprBps, auth.salt), auth);
        _activateIfFull(id, full);
    }

    /// @notice The EIP-3009 nonce a signed funding must carry.
    /// @param id Loan.
    /// @param aprBps Yearly rate the lender signed for.
    /// @param salt Chosen by the signer.
    /// @return The nonce.
    function fundNonce(bytes32 id, uint16 aprBps, bytes32 salt) public view returns (bytes32) {
        return keccak256(abi.encode(FUND_INTENT, address(this), id, aprBps, salt));
    }

    /// @notice The EIP-3009 nonce a signed repayment must carry.
    /// @param intent {REPAY_INTENT}.
    /// @param id Loan.
    /// @param salt Chosen by the signer.
    /// @return The nonce.
    function intentNonce(bytes32 intent, bytes32 id, bytes32 salt) public view returns (bytes32) {
        return keccak256(abi.encode(intent, address(this), id, salt));
    }

    /// @notice Withdraws an open request before it is full. The borrower or an operator.
    /// @param id Loan to cancel.
    function cancel(bytes32 id) external {
        Loan storage loan = _open(id);
        if (msg.sender != loan.borrower && !roles.hasRole(Roles.OPERATOR, msg.sender)) revert NotAllowed();
        loan.status = Status.Cancelled;
        emit Cancelled(id);
    }

    /// @notice Closes an open request whose funding window ran out. Anyone may call it.
    /// @param id Loan to close.
    function expire(bytes32 id) external {
        Loan storage loan = _open(id);
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp <= loan.fundingEnds) revert FundingStillOpen();
        loan.status = Status.Cancelled;
        emit Cancelled(id);
    }

    /// @notice Takes back the caller's share of a cancelled loan. Each lender pulls their own, so one
    ///         lender can never block the others.
    /// @param id Cancelled loan.
    function refund(bytes32 id) external nonReentrant {
        _refund(id, msg.sender);
    }

    /// @notice {refund} for `lender`, sent by anyone; the money only ever goes to the lender.
    /// @param id Cancelled loan.
    /// @param lender Lender being paid back.
    function refundFor(bytes32 id, address lender) external nonReentrant {
        _refund(id, lender);
    }

    // ------------------------------------------------------------------ repaying

    /// @notice Pays part of what a running loan owes. Anyone may pay, so the borrower can pay from any
    ///         wallet. The caller must have approved this contract for `amount`.
    /// @param id Loan being repaid, active or in default.
    /// @param amount At most what is still owed.
    function repay(bytes32 id, uint256 amount) external nonReentrant {
        _recordRepayment(id, msg.sender, amount);
        asset.safeTransferFrom(msg.sender, address(this), amount);
    }

    /// @notice {repay} paid by `payer`'s signed EIP-3009 transfer, sent by anyone. The nonce must be
    ///         `intentNonce(REPAY_INTENT, id, salt)`.
    /// @param id Loan being repaid, active or in default.
    /// @param payer Wallet that signed; usually the borrower.
    /// @param amount At most what is still owed.
    /// @param auth The payer's signed transfer.
    function repayWithAuthorization(bytes32 id, address payer, uint256 amount, Authorization calldata auth)
        external
        nonReentrant
    {
        _recordRepayment(id, payer, amount);
        _pull(payer, amount, intentNonce(REPAY_INTENT, id, auth.salt), auth);
    }

    /// @notice Marks a loan in default once its oldest unpaid installment is more than 90 days late
    ///         (PRD 7.2). Anyone may call it. What is still owed stays owed: later repayments are shared
    ///         the same way.
    /// @param id Active loan.
    function markDefault(bytes32 id) external {
        Loan storage loan = _loans[id];
        if (loan.status != Status.Active) revert WrongStatus(loan.status);
        // forge-lint: disable-next-line(block-timestamp)
        uint256 late =
            LoanMath.daysPastDue(loan.startedAt, loan.totalDue, loan.termMonths, loan.repaid, block.timestamp);
        if (late <= Limits.DEFAULT_AFTER_DAYS) revert NotInDefault();
        loan.status = Status.Defaulted;
        emit Defaulted(id, loan.repaid, loan.totalDue);
    }

    // ------------------------------------------------------------------ taking what is owed

    /// @notice What the schedule owes lenders in all: principal plus interest, minus the platform's part of
    ///         the interest.
    /// @param id Loan.
    /// @return What lenders are owed in all.
    function lendersDue(bytes32 id) public view returns (uint256) {
        Loan storage loan = _existing(id);
        // Nothing is owed until the first lender has set the rate.
        if (loan.totalDue == 0) return 0;
        uint256 interest = loan.totalDue - loan.principal;
        // Rounded to the nearest unit, like the schedule off-chain.
        uint256 platform = (interest * PLATFORM_FEE_BPS + loan.aprBps / 2) / loan.aprBps;
        return loan.totalDue - Math.min(platform, interest);
    }

    /// @notice What a lender can take out now.
    /// @param id Loan.
    /// @param lender The lender.
    /// @return Units the lender can claim: their share of everything repaid so far (up to what lenders are
    ///         owed), less what they already took.
    function claimable(bytes32 id, address lender) public view returns (uint256) {
        Loan storage loan = _existing(id);
        if (loan.status == Status.Open || loan.status == Status.Cancelled) return 0;
        uint256 toLenders = Math.min(loan.repaid, lendersDue(id));
        return Math.mulDiv(shareOf[id][lender], toLenders, loan.principal) - claimedBy[id][lender];
    }

    /// @notice Takes what the caller is owed so far.
    /// @param id Loan.
    function claim(bytes32 id) external nonReentrant {
        _claim(id, msg.sender);
    }

    /// @notice {claim} for `lender`, sent by anyone; the money only ever goes to the lender.
    /// @param id Loan.
    /// @param lender Lender being paid.
    function claimFor(bytes32 id, address lender) external nonReentrant {
        _claim(id, lender);
    }

    /// @notice What the platform can take out now: whatever was repaid above what lenders are owed.
    /// @param id Loan.
    /// @return Units the platform can claim.
    function platformClaimable(bytes32 id) public view returns (uint256) {
        Loan storage loan = _existing(id);
        uint256 due = lendersDue(id);
        return loan.repaid > due ? loan.repaid - due - platformClaimed[id] : 0;
    }

    /// @notice Sends the platform's part to {feeRecipient}. Anyone may call it.
    /// @param id Loan.
    function claimPlatform(bytes32 id) external nonReentrant {
        uint256 amount = platformClaimable(id);
        if (amount == 0) revert NothingToClaim();
        platformClaimed[id] += amount;
        // forge-lint: disable-next-line(reentrancy-events)
        emit PlatformClaimed(id, feeRecipient, amount);
        asset.safeTransfer(feeRecipient, amount);
    }

    /// @notice The loan record.
    /// @param id Loan.
    /// @return The stored loan; its status is None when the id is unknown.
    function loanOf(bytes32 id) external view returns (Loan memory) {
        return _loans[id];
    }

    // ------------------------------------------------------------------ internal

    /// @dev Checks a funding and records the share; returns whether the loan is now full. The first funding
    ///      sets the loan's rate and total due; a later one must name that rate.
    function _recordFunding(bytes32 id, address lender, uint256 amount, uint16 aprBps) private returns (bool full) {
        Loan storage loan = _open(id);
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp > loan.fundingEnds) revert FundingClosed();
        if (lender == loan.borrower) revert SelfFunding();

        uint256 left = loan.principal - loan.funded;
        if (amount == 0 || amount > left) revert ExceedsRemaining();
        if (amount < MIN_CONTRIBUTION && amount != left) revert BelowMinimum();

        if (loan.aprBps == 0) {
            // Reverts for a rate outside 7,5% to 12%.
            uint256 totalDue = LoanMath.monthlyInstallment(loan.principal, aprBps, loan.termMonths) * loan.termMonths;
            loan.aprBps = aprBps;
            loan.totalDue = totalDue;
            // {LoanMath} is an internal library; there is no external call before this event.
            // forge-lint: disable-next-line(reentrancy-events)
            emit RateSet(id, lender, aprBps, totalDue);
        } else if (aprBps != loan.aprBps) {
            revert RateMismatch();
        }

        shareOf[id][lender] += amount;
        loan.funded += amount;
        full = loan.funded == loan.principal;
        if (full) {
            loan.status = Status.Active;
            // forge-lint: disable-next-line(unsafe-typecast)
            loan.startedAt = uint64(block.timestamp);
        }
        // forge-lint: disable-next-line(reentrancy-events)
        emit Funded(id, lender, amount, loan.funded);
    }

    /// @dev Takes `amount` from `from` on their signed transfer to this contract.
    function _pull(address from, uint256 amount, bytes32 nonce, Authorization calldata auth) private {
        IERC3009(address(asset))
            .receiveWithAuthorization(
                from, address(this), amount, auth.validAfter, auth.validBefore, nonce, auth.signature
            );
    }

    /// @dev Pays the principal to the borrower once the loan is full.
    function _activateIfFull(bytes32 id, bool full) private {
        if (!full) return;
        Loan storage loan = _loans[id];
        // forge-lint: disable-next-line(reentrancy-events)
        emit Activated(id, loan.borrower, loan.principal);
        asset.safeTransfer(loan.borrower, loan.principal);
    }

    function _recordRepayment(bytes32 id, address payer, uint256 amount) private {
        Loan storage loan = _loans[id];
        if (loan.status != Status.Active && loan.status != Status.Defaulted) revert WrongStatus(loan.status);
        if (amount == 0 || amount > loan.totalDue - loan.repaid) revert ExceedsRemaining();

        loan.repaid += amount;
        emit Repaid(id, payer, amount, loan.repaid);
        if (loan.repaid == loan.totalDue) {
            loan.status = Status.Repaid;
            emit Closed(id);
        }
    }

    function _refund(bytes32 id, address lender) private {
        Loan storage loan = _loans[id];
        if (loan.status != Status.Cancelled) revert WrongStatus(loan.status);
        uint256 amount = shareOf[id][lender];
        if (amount == 0) revert NothingToClaim();
        shareOf[id][lender] = 0;
        emit Refunded(id, lender, amount);
        asset.safeTransfer(lender, amount);
    }

    function _claim(bytes32 id, address lender) private {
        uint256 amount = claimable(id, lender);
        if (amount == 0) revert NothingToClaim();
        claimedBy[id][lender] += amount;
        // State is updated first and the token call comes after; nonReentrant guards both.
        // forge-lint: disable-next-line(reentrancy-events)
        emit Claimed(id, lender, amount);
        asset.safeTransfer(lender, amount);
    }

    function _existing(bytes32 id) private view returns (Loan storage loan) {
        loan = _loans[id];
        if (loan.status == Status.None) revert NoSuchLoan();
    }

    function _open(bytes32 id) private view returns (Loan storage loan) {
        loan = _loans[id];
        if (loan.status != Status.Open) revert WrongStatus(loan.status);
    }
}
