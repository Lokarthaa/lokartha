// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IAttestationRegistry} from "./interfaces/IAttestationRegistry.sol";
import {Authorization, IERC3009} from "./interfaces/IERC3009.sol";
import {IRoleRegistry} from "./interfaces/IRoleRegistry.sol";
import {IShareLedger, LokarthaCreditSFT} from "./LokarthaCreditSFT.sol";
import {Limits, Roles} from "./types/LokarthaTypes.sol";

/// @title InvoiceBook
/// @notice Level 2 invoice financing (PRD 6.2): a business asks for an advance against an invoice, many
///         lenders fund shares of it, and each share is an ERC-3525 token ({LokarthaCreditSFT}) in a slot per
///         invoice. The advance is paid out when it is full. The buyer's payment (or the business's) comes in
///         once, at the end, and is shared by token value. Lenders are paid first, up to what the schedule
///         owes them; the platform's part of the interest is paid last.
/// @dev Amounts are token units (MockIDRX: 1 Rupiah = 100 units). Whoever holds a token when a payout is
///      taken gets it: the token contract calls {beforeTokenMove} and {beforeValueMove} so a share that is
///      sold or split is paid up to that moment first. The score, the buyer's confirmation and the invoice
///      itself are checked off-chain; the contract bounds the terms and commits to a signed attestation.
///      Rounding: a share's payout is rounded down, so a few units can stay in the contract.
contract InvoiceBook is IShareLedger, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @notice Where an invoice stands.
    enum Status {
        None,
        Open,
        Active,
        Repaid,
        Defaulted,
        Cancelled,
        Expired
    }

    /// @notice One financed invoice. The slot of its tokens is `uint256(id)`.
    struct Invoice {
        address borrower;
        Status status;
        uint16 termDays;
        uint16 aprBps;
        uint64 fundingEnds;
        uint64 startedAt;
        uint256 advance;
        uint256 funded;
        uint256 totalDue;
        uint256 repaid;
        bytes32 attestationId;
        /// @dev Paid to lenders so far, and the same per unit of value scaled by {SCALE}.
        uint256 toLenders;
        uint256 perValue;
    }

    /// @notice How long lenders have to fill an invoice.
    uint256 public constant FUNDING_WINDOW = 7 days;
    /// @notice Smallest share, unless it is all that is left.
    uint256 public constant MIN_CONTRIBUTION = 100_000 * Limits.RUPIAH;
    /// @notice Tag of a signed funding, part of its EIP-3009 nonce (see {intentNonce}).
    bytes32 public constant FUND_INTENT = keccak256("Lokartha.InvoiceBook.fund");
    /// @notice Tag of a signed repayment, part of its EIP-3009 nonce (see {intentNonce}).
    bytes32 public constant REPAY_INTENT = keccak256("Lokartha.InvoiceBook.repay");
    /// @notice Smallest and largest advance: 70% of an invoice of Rp25 million to Rp150 million.
    uint256 public constant MIN_ADVANCE = 17_500_000 * Limits.RUPIAH;
    uint256 public constant MAX_ADVANCE = 105_000_000 * Limits.RUPIAH;
    /// @notice Shortest and longest time from the advance to the due date.
    uint16 public constant MIN_TERM_DAYS = 30;
    uint16 public constant MAX_TERM_DAYS = 180;
    /// @notice The platform's part of the interest, as a share of the yearly rate (basis points).
    uint256 public constant PLATFORM_FEE_BPS = 150;
    uint256 private constant SCALE = 1e18;
    uint256 private constant BPS_TIMES_DAYS_PER_YEAR = 3_650_000;

    /// @notice The token that is lent.
    IERC20 public immutable asset;
    /// @notice The role registry; an OPERATOR opens invoices.
    IRoleRegistry public immutable roles;
    /// @notice Receives the platform's part of the interest.
    address public immutable feeRecipient;
    /// @notice Holds the signed score commitments an invoice must be opened on.
    IAttestationRegistry public immutable attestations;
    /// @notice The share tokens. Its book must be this contract.
    LokarthaCreditSFT public immutable shares;

    mapping(bytes32 id => Invoice) private _invoices;
    /// @dev What was already settled for a token, at `value * perValue / SCALE`.
    mapping(uint256 tokenId => uint256) private _settled;
    uint256 private _platformPaid;
    mapping(bytes32 id => uint256) private _platformTaken;

    /// @notice An invoice was opened.
    event InvoiceCreated(
        bytes32 indexed id,
        address indexed borrower,
        uint256 advance,
        uint256 totalDue,
        uint16 aprBps,
        uint16 termDays,
        uint64 fundingEnds
    );
    /// @notice A lender took a share; `tokenId` is the token that holds it.
    event Funded(bytes32 indexed id, address indexed lender, uint256 tokenId, uint256 amount, uint256 funded);
    /// @notice The invoice is full and the advance was paid out.
    event Activated(bytes32 indexed id, address indexed borrower, uint256 advance, uint64 dueAt);
    /// @notice The invoice was cancelled before it was full.
    event Cancelled(bytes32 indexed id);
    /// @notice The funding window ended without a full invoice.
    event Expired(bytes32 indexed id);
    /// @notice A share was returned and its token destroyed.
    event Refunded(bytes32 indexed id, address indexed holder, uint256 tokenId, uint256 amount);
    /// @notice A payment came in.
    event Repaid(bytes32 indexed id, address indexed payer, uint256 amount, uint256 repaid);
    /// @notice The invoice is fully paid.
    event Closed(bytes32 indexed id);
    /// @notice The invoice was marked in default.
    event Defaulted(bytes32 indexed id, uint256 repaid, uint256 totalDue);
    /// @notice A token's holder was paid.
    event Claimed(uint256 indexed tokenId, address indexed holder, uint256 amount);
    /// @notice The platform took its part.
    event PlatformClaimed(bytes32 indexed id, address indexed to, uint256 amount);

    /// @notice The caller is not an operator.
    error NotOperator();
    /// @notice The caller is not the share token contract.
    error NotShares();
    /// @notice An invoice with this id exists.
    error InvoiceExists();
    /// @notice No invoice with this id.
    error NoSuchInvoice();
    /// @notice The invoice is not in a state that allows this.
    error WrongStatus(Status status);
    /// @notice Amount or terms are out of bounds.
    error InvalidAmount();
    /// @notice The borrower cannot fund their own invoice.
    error SelfFunding();
    /// @notice The funding window ended.
    error FundingClosed();
    /// @notice The funding window is still open.
    error FundingStillOpen();
    /// @notice Below the minimum share, and not the last bit.
    error BelowMinimum();
    /// @notice More than is left to fund or to pay.
    error ExceedsRemaining();
    /// @notice Only the holder of the token may do this.
    error NotAllowed();
    /// @notice There is nothing to pay out.
    error NothingToClaim();
    /// @notice The invoice is not more than 90 days late.
    error NotInDefault();
    /// @notice The score attestation is missing, expired, or belongs to another invoice.
    error NoAttestation();
    /// @notice A zero address was given.
    error ZeroAddress();

    /// @param asset_ Token that is lent.
    /// @param roles_ Role registry.
    /// @param feeRecipient_ Receives the platform's part of the interest.
    /// @param attestations_ Registry of the signed score commitments.
    /// @param shares_ Share token; the deployer wires this contract into it after deployment.
    constructor(
        IERC20 asset_,
        IRoleRegistry roles_,
        address feeRecipient_,
        IAttestationRegistry attestations_,
        LokarthaCreditSFT shares_
    ) {
        if (
            address(asset_) == address(0) || address(roles_) == address(0) || feeRecipient_ == address(0)
                || address(attestations_) == address(0) || address(shares_) == address(0)
        ) revert ZeroAddress();
        asset = asset_;
        roles = roles_;
        feeRecipient = feeRecipient_;
        attestations = attestations_;
        shares = shares_;
    }

    modifier onlyShares() {
        if (msg.sender != address(shares)) revert NotShares();
        _;
    }

    // ------------------------------------------------------------------ opening

    /// @notice Opens an invoice to lenders. Operator only. The total due cannot be above the simple-interest
    ///         ceiling (rounded up to the Rupiah), so the operator cannot charge more than the formula.
    /// @param id Reference of the invoice, the same as in the database.
    /// @param borrower Receives the advance once the invoice is full.
    /// @param advance The part of the invoice paid out, 70% of its value.
    /// @param aprBps Yearly rate in basis points.
    /// @param termDays Days from the advance to the due date, 30 to 180.
    /// @param totalDue Advance plus interest, paid once.
    /// @param attestationId A fresh attestation recorded for this `id` as its application reference.
    function create(
        bytes32 id,
        address borrower,
        uint256 advance,
        uint16 aprBps,
        uint16 termDays,
        uint256 totalDue,
        bytes32 attestationId
    ) external {
        if (!roles.hasRole(Roles.OPERATOR, msg.sender)) revert NotOperator();
        if (borrower == address(0)) revert ZeroAddress();
        if (_invoices[id].status != Status.None) revert InvoiceExists();
        if (!attestations.isValidFor(attestationId, id)) revert NoAttestation();
        if (
            advance < MIN_ADVANCE || advance > MAX_ADVANCE || advance % Limits.RUPIAH != 0 || termDays < MIN_TERM_DAYS
                || termDays > MAX_TERM_DAYS || totalDue < advance || totalDue % Limits.RUPIAH != 0
                || totalDue > ceilingDue(advance, aprBps, termDays)
        ) revert InvalidAmount();

        // forge-lint: disable-next-line(unsafe-typecast)
        uint64 fundingEnds = uint64(block.timestamp + FUNDING_WINDOW);
        _invoices[id] = Invoice({
            borrower: borrower,
            status: Status.Open,
            termDays: termDays,
            aprBps: aprBps,
            fundingEnds: fundingEnds,
            startedAt: 0,
            advance: advance,
            funded: 0,
            totalDue: totalDue,
            repaid: 0,
            attestationId: attestationId,
            toLenders: 0,
            perValue: 0
        });
        // forge-lint: disable-next-line(reentrancy-events)
        emit InvoiceCreated(id, borrower, advance, totalDue, aprBps, termDays, fundingEnds);
    }

    /// @notice The most that may be due for these terms: the advance plus simple interest, rounded up to the
    ///         Rupiah.
    /// @param advance Advance.
    /// @param aprBps Yearly rate in basis points.
    /// @param termDays Days.
    /// @return The ceiling for `totalDue`.
    function ceilingDue(uint256 advance, uint16 aprBps, uint16 termDays) public pure returns (uint256) {
        uint256 interest = Math.mulDiv(advance, uint256(aprBps) * termDays, BPS_TIMES_DAYS_PER_YEAR, Math.Rounding.Ceil);
        uint256 due = advance + interest;
        return Math.ceilDiv(due, Limits.RUPIAH) * Limits.RUPIAH;
    }

    // ------------------------------------------------------------------ funding

    /// @notice Puts `amount` of the caller's tokens into an open invoice and gives back a share token. When
    ///         the invoice is full the advance is paid to the borrower. The caller must have approved this
    ///         contract for `amount`.
    /// @param id Invoice to fund.
    /// @param amount At least {MIN_CONTRIBUTION}, unless it is exactly what is left; never more than is left.
    /// @return tokenId The share token.
    function fund(bytes32 id, uint256 amount) external nonReentrant returns (uint256 tokenId) {
        asset.safeTransferFrom(msg.sender, address(this), amount);
        tokenId = _fund(id, msg.sender, amount);
    }

    /// @notice {fund} for `lender`, paid by their signed EIP-3009 transfer to this contract and sent by anyone
    ///         (Lokartha's relayer). The nonce must be `intentNonce(FUND_INTENT, id, auth.salt)`.
    /// @param id Invoice to fund.
    /// @param lender Wallet that signed; it gets the share token.
    /// @param amount As for {fund}.
    /// @param auth The lender's signed transfer.
    /// @return tokenId The share token.
    function fundWithAuthorization(bytes32 id, address lender, uint256 amount, Authorization calldata auth)
        external
        nonReentrant
        returns (uint256 tokenId)
    {
        _pull(lender, amount, intentNonce(FUND_INTENT, id, auth.salt), auth);
        tokenId = _fund(id, lender, amount);
    }

    /// @notice The EIP-3009 nonce a signed funding or repayment must carry.
    /// @param intent {FUND_INTENT} or {REPAY_INTENT}.
    /// @param id Invoice.
    /// @param salt Chosen by the signer.
    /// @return The nonce.
    function intentNonce(bytes32 intent, bytes32 id, bytes32 salt) public view returns (bytes32) {
        return keccak256(abi.encode(intent, address(this), id, salt));
    }

    function _fund(bytes32 id, address lender, uint256 amount) private returns (uint256 tokenId) {
        Invoice storage inv = _open(id);
        if (lender == inv.borrower) revert SelfFunding();
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp > inv.fundingEnds) revert FundingClosed();
        uint256 left = inv.advance - inv.funded;
        if (amount == 0 || amount > left) revert ExceedsRemaining();
        if (amount < MIN_CONTRIBUTION && amount != left) revert BelowMinimum();

        inv.funded += amount;
        tokenId = shares.mint(lender, uint256(id), amount);
        _settled[tokenId] = 0;
        // forge-lint: disable-next-line(reentrancy-events)
        emit Funded(id, lender, tokenId, amount, inv.funded);

        if (inv.funded == inv.advance) {
            inv.status = Status.Active;
            // forge-lint: disable-next-line(unsafe-typecast)
            inv.startedAt = uint64(block.timestamp);
            asset.safeTransfer(inv.borrower, inv.advance);
            // forge-lint: disable-next-line(reentrancy-events)
            emit Activated(id, inv.borrower, inv.advance, inv.startedAt + uint64(inv.termDays) * 1 days);
        }
    }

    /// @notice Withdraws an open invoice. The borrower or an operator; shares are then refunded by their
    ///         holders.
    /// @param id Invoice.
    function cancel(bytes32 id) external {
        Invoice storage inv = _open(id);
        if (msg.sender != inv.borrower && !roles.hasRole(Roles.OPERATOR, msg.sender)) revert NotAllowed();
        inv.status = Status.Cancelled;
        // forge-lint: disable-next-line(reentrancy-events)
        emit Cancelled(id);
    }

    /// @notice Closes an invoice whose funding window ended unfilled. Anyone.
    /// @param id Invoice.
    function expire(bytes32 id) external {
        Invoice storage inv = _open(id);
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp <= inv.fundingEnds) revert FundingStillOpen();
        inv.status = Status.Expired;
        emit Expired(id);
    }

    /// @notice Returns a share of a cancelled or expired invoice to its holder and destroys the token.
    /// @param tokenId A share token of that invoice. Only its holder may call.
    function refund(uint256 tokenId) external nonReentrant {
        if (shares.ownerOf(tokenId) != msg.sender) revert NotAllowed();
        _refund(tokenId);
    }

    /// @notice {refund} sent by anyone; the money only ever goes to the token's holder.
    /// @param tokenId A share token of a cancelled or expired invoice.
    function refundFor(uint256 tokenId) external nonReentrant {
        _refund(tokenId);
    }

    function _refund(uint256 tokenId) private {
        bytes32 id = bytes32(shares.slotOf(tokenId));
        Invoice storage inv = _invoices[id];
        if (inv.status != Status.Cancelled && inv.status != Status.Expired) revert WrongStatus(inv.status);
        address holder = shares.ownerOf(tokenId);
        uint256 amount = shares.balanceOf(tokenId);
        inv.funded -= amount;
        shares.burn(tokenId);
        asset.safeTransfer(holder, amount);
        // forge-lint: disable-next-line(reentrancy-events)
        emit Refunded(id, holder, tokenId, amount);
    }

    // ------------------------------------------------------------------ paying back

    /// @notice Pays towards an invoice, for the business or for the buyer. Anyone. The caller must have
    ///         approved this contract. Works after default too.
    /// @param id Active or defaulted invoice.
    /// @param amount Up to what is still due.
    function repay(bytes32 id, uint256 amount) external nonReentrant {
        _recordRepayment(id, msg.sender, amount);
        asset.safeTransferFrom(msg.sender, address(this), amount);
    }

    /// @notice {repay} paid by `payer`'s signed EIP-3009 transfer, sent by anyone. The nonce must be
    ///         `intentNonce(REPAY_INTENT, id, auth.salt)`.
    /// @param id Active or defaulted invoice.
    /// @param payer Wallet that signed: the business, or the buyer.
    /// @param amount Up to what is still due.
    /// @param auth The payer's signed transfer.
    function repayWithAuthorization(bytes32 id, address payer, uint256 amount, Authorization calldata auth)
        external
        nonReentrant
    {
        _recordRepayment(id, payer, amount);
        _pull(payer, amount, intentNonce(REPAY_INTENT, id, auth.salt), auth);
    }

    function _pull(address from, uint256 amount, bytes32 nonce, Authorization calldata auth) private {
        IERC3009(address(asset))
            .receiveWithAuthorization(
                from, address(this), amount, auth.validAfter, auth.validBefore, nonce, auth.signature
            );
    }

    function _recordRepayment(bytes32 id, address payer, uint256 amount) private {
        Invoice storage inv = _invoices[id];
        if (inv.status != Status.Active && inv.status != Status.Defaulted) revert WrongStatus(inv.status);
        if (amount == 0 || amount > inv.totalDue - inv.repaid) revert ExceedsRemaining();

        uint256 toLenders = Math.min(amount, lendersDue(id) - inv.toLenders);
        inv.repaid += amount;
        inv.toLenders += toLenders;
        inv.perValue += toLenders * SCALE / inv.advance;
        // The only external call comes last, after state is final.
        // forge-lint: disable-next-line(reentrancy-events)
        emit Repaid(id, payer, amount, inv.repaid);
        if (inv.repaid == inv.totalDue) {
            inv.status = Status.Repaid;
            // forge-lint: disable-next-line(reentrancy-events)
            emit Closed(id);
        }
    }

    /// @notice Marks an invoice in default once it is more than 90 days past its due date. Anyone.
    /// @param id Active invoice.
    function markDefault(bytes32 id) external {
        Invoice storage inv = _invoices[id];
        if (inv.status != Status.Active) revert WrongStatus(inv.status);
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp <= uint256(inv.startedAt) + (uint256(inv.termDays) + Limits.DEFAULT_AFTER_DAYS) * 1 days) {
            revert NotInDefault();
        }
        inv.status = Status.Defaulted;
        emit Defaulted(id, inv.repaid, inv.totalDue);
    }

    // ------------------------------------------------------------------ taking what is owed

    /// @notice What the schedule owes lenders in all: the advance plus interest, minus the platform's part.
    /// @param id Invoice.
    /// @return What lenders are owed in total.
    function lendersDue(bytes32 id) public view returns (uint256) {
        Invoice storage inv = _existing(id);
        uint256 interest = inv.totalDue - inv.advance;
        uint256 platform = inv.aprBps == 0 ? 0 : (interest * PLATFORM_FEE_BPS + inv.aprBps / 2) / inv.aprBps;
        return inv.totalDue - Math.min(platform, interest);
    }

    /// @notice What a token's holder can take now.
    /// @param tokenId Share token.
    /// @return amount The amount.
    function claimable(uint256 tokenId) public view returns (uint256 amount) {
        Invoice storage inv = _existing(bytes32(shares.slotOf(tokenId)));
        uint256 earned = shares.balanceOf(tokenId) * inv.perValue / SCALE;
        amount = earned - _settled[tokenId];
    }

    /// @notice Pays a token's holder what they are owed. Anyone may call; the holder is paid.
    /// @param tokenId Share token.
    function claim(uint256 tokenId) external nonReentrant {
        uint256 amount = _settle(tokenId);
        if (amount == 0) revert NothingToClaim();
    }

    /// @notice What the platform can take from an invoice now: what was repaid above what lenders are owed.
    /// @param id Invoice.
    /// @return The amount.
    function platformClaimable(bytes32 id) public view returns (uint256) {
        Invoice storage inv = _existing(id);
        return inv.repaid - inv.toLenders - _platformTaken[id];
    }

    /// @notice Pays the platform's part to `feeRecipient`. Anyone may call.
    /// @param id Invoice.
    function claimPlatform(bytes32 id) external nonReentrant {
        uint256 amount = platformClaimable(id);
        if (amount == 0) revert NothingToClaim();
        _platformTaken[id] += amount;
        _platformPaid += amount;
        asset.safeTransfer(feeRecipient, amount);
        // forge-lint: disable-next-line(reentrancy-events)
        emit PlatformClaimed(id, feeRecipient, amount);
    }

    /// @notice An invoice's record.
    /// @param id Invoice.
    /// @return The invoice.
    function invoiceOf(bytes32 id) external view returns (Invoice memory) {
        return _existing(id);
    }

    // ------------------------------------------------------------------ share ledger (called by the token)

    /// @inheritdoc IShareLedger
    function beforeTokenMove(uint256 tokenId) external onlyShares {
        _settle(tokenId);
    }

    /// @inheritdoc IShareLedger
    function beforeValueMove(uint256 fromTokenId, uint256 toTokenId) external onlyShares {
        _settle(fromTokenId);
        _settle(toTokenId);
    }

    /// @inheritdoc IShareLedger
    function afterValueMove(uint256 fromTokenId, uint256 toTokenId) external onlyShares {
        _restart(fromTokenId);
        _restart(toTokenId);
    }

    // ------------------------------------------------------------------ internal

    /// @dev Pays the token's owner what the token earned, then starts its account again.
    function _settle(uint256 tokenId) private returns (uint256 amount) {
        amount = claimable(tokenId);
        _restart(tokenId);
        if (amount != 0) {
            address holder = shares.ownerOf(tokenId);
            asset.safeTransfer(holder, amount);
            // forge-lint: disable-next-line(reentrancy-events)
            emit Claimed(tokenId, holder, amount);
        }
    }

    /// @dev Records that the token is settled for its current value.
    function _restart(uint256 tokenId) private {
        Invoice storage inv = _invoices[bytes32(shares.slotOf(tokenId))];
        _settled[tokenId] = shares.balanceOf(tokenId) * inv.perValue / SCALE;
    }

    function _existing(bytes32 id) private view returns (Invoice storage inv) {
        inv = _invoices[id];
        if (inv.status == Status.None) revert NoSuchInvoice();
    }

    function _open(bytes32 id) private view returns (Invoice storage inv) {
        inv = _existing(id);
        if (inv.status != Status.Open) revert WrongStatus(inv.status);
    }
}
