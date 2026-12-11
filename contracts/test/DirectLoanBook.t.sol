// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {DirectLoanBook} from "../src/DirectLoanBook.sol";
import {MockIDRX} from "../src/MockIDRX.sol";
import {IPoolRegistry} from "../src/interfaces/IPoolRegistry.sol";
import {IRoleRegistry} from "../src/interfaces/IRoleRegistry.sol";
import {LoanMath} from "../src/libraries/LoanMath.sol";
import {Limits, Roles} from "../src/types/LokarthaTypes.sol";
import {AttestationInput, IAttestationRegistry} from "../src/interfaces/IAttestationRegistry.sol";
import {MockPoolRegistry} from "./utils/MockPoolRegistry.sol";

/// @dev Attestation registry double: an attestation is valid for the application it was set for.
contract StubAttestations is IAttestationRegistry {
    mapping(bytes32 id => bytes32 applicationRef) public forApplication;

    function set(bytes32 id, bytes32 applicationRef) external {
        forApplication[id] = applicationRef;
    }

    function record(AttestationInput calldata, bytes calldata) external pure returns (bytes32) {
        return bytes32(0);
    }

    function isValidFor(bytes32 id, bytes32 applicationRef) external view returns (bool) {
        return forApplication[id] == applicationRef && applicationRef != bytes32(0);
    }

    function digest(AttestationInput calldata) external pure returns (bytes32) {
        return bytes32(0);
    }
}

contract DirectLoanBookTest is Test {
    MockIDRX internal token;
    MockPoolRegistry internal registry;
    DirectLoanBook internal book;
    StubAttestations internal attestations;

    address internal deployer = makeAddr("deployer");
    address internal bridge = makeAddr("bridge");
    address internal operator = makeAddr("operator");
    address internal platform = makeAddr("platform");
    address internal borrower = makeAddr("borrower");
    address internal lenderA = makeAddr("lenderA");
    address internal lenderB = makeAddr("lenderB");
    address internal stranger = makeAddr("stranger");

    bytes32 internal constant ID = keccak256("loan-1");
    bytes32 internal constant ATT = keccak256("attestation-1");
    uint256 internal refs;

    uint16 internal constant APR = 900;
    uint8 internal constant MONTHS = 4;

    event RateSet(bytes32 indexed id, address indexed lender, uint16 aprBps, uint256 totalDue);
    event Funded(bytes32 indexed id, address indexed lender, uint256 amount, uint256 funded);
    event Activated(bytes32 indexed id, address indexed borrower, uint256 principal);
    event Cancelled(bytes32 indexed id);
    event Refunded(bytes32 indexed id, address indexed lender, uint256 amount);
    event Repaid(bytes32 indexed id, address indexed payer, uint256 amount, uint256 repaid);
    event Closed(bytes32 indexed id);
    event Claimed(bytes32 indexed id, address indexed lender, uint256 amount);
    event PlatformClaimed(bytes32 indexed id, address indexed to, uint256 amount);
    event Defaulted(bytes32 indexed id, uint256 repaid, uint256 totalDue);

    function setUp() public {
        token = new MockIDRX(deployer);
        registry = new MockPoolRegistry();
        registry.setRole(Roles.BRIDGE, bridge, true);
        registry.setRole(Roles.OPERATOR, operator, true);
        vm.prank(deployer);
        token.setRegistry(IPoolRegistry(address(registry)));
        attestations = new StubAttestations();
        attestations.set(ATT, ID);
        book = new DirectLoanBook(token, IRoleRegistry(address(registry)), platform, attestations);
    }

    // ------------------------------------------------------------------ helpers

    /// @dev Rupiah to token units.
    function rp(uint256 rupiah) internal pure returns (uint256) {
        return rupiah * Limits.RUPIAH;
    }

    function give(address to, uint256 amount) internal {
        vm.prank(bridge);
        token.mintToWallet(to, amount, bytes32(++refs));
        vm.prank(to);
        token.approve(address(book), type(uint256).max);
    }

    /// @dev What the annuity formula gives at `apr`: the total due once the first lender sets that rate.
    function dueAt(uint256 principal, uint16 apr) internal pure returns (uint256) {
        return LoanMath.monthlyInstallment(principal, apr, MONTHS) * MONTHS;
    }

    /// @dev Opens a request (no rate yet). Returns the total due it will have once funded at {APR}.
    function open(uint256 principal) internal returns (uint256 due) {
        vm.prank(operator);
        book.create(ID, borrower, principal, MONTHS, ATT);
        due = dueAt(principal, APR);
    }

    function fund(address lender, uint256 amount) internal {
        fundAt(lender, amount, APR);
    }

    function fundAt(address lender, uint256 amount, uint16 apr) internal {
        give(lender, amount);
        vm.prank(lender);
        book.fund(ID, amount, apr);
    }

    /// @dev Rp5.000.000 loan, funded Rp3.000.000 by A and Rp2.000.000 by B, so it is paid out.
    function active() internal returns (uint256 due) {
        due = open(rp(5_000_000));
        fund(lenderA, rp(3_000_000));
        fund(lenderB, rp(2_000_000));
    }

    function repay(address payer, uint256 amount) internal {
        give(payer, amount);
        vm.prank(payer);
        book.repay(ID, amount);
    }

    // ------------------------------------------------------------------ create

    function test_create_storesTheLoanWithoutARate() public {
        open(rp(5_000_000));
        DirectLoanBook.Loan memory loan = book.loanOf(ID);
        assertEq(loan.borrower, borrower);
        assertEq(uint8(loan.status), uint8(DirectLoanBook.Status.Open));
        assertEq(loan.principal, rp(5_000_000));
        assertEq(loan.termMonths, MONTHS);
        assertEq(loan.fundingEnds, block.timestamp + 7 days);
        // The first lender sets the rate, so there is neither a rate nor a total due yet.
        assertEq(loan.aprBps, 0);
        assertEq(loan.totalDue, 0);
    }

    function test_create_onlyOperator() public {
        vm.prank(stranger);
        vm.expectRevert(DirectLoanBook.NotOperator.selector);
        book.create(ID, borrower, rp(5_000_000), MONTHS, ATT);
    }

    function test_create_idIsUnique() public {
        open(rp(5_000_000));
        vm.prank(operator);
        vm.expectRevert(DirectLoanBook.LoanExists.selector);
        book.create(ID, borrower, rp(5_000_000), MONTHS, ATT);
    }

    function test_create_rejectsZeroBorrower() public {
        vm.prank(operator);
        vm.expectRevert(DirectLoanBook.ZeroAddress.selector);
        book.create(ID, address(0), rp(5_000_000), MONTHS, ATT);
    }

    function test_create_principalMustBeInRangeAndWholeRupiah() public {
        vm.startPrank(operator);
        vm.expectRevert(DirectLoanBook.InvalidAmount.selector);
        book.create(ID, borrower, rp(1_999_999), MONTHS, ATT);
        vm.expectRevert(DirectLoanBook.InvalidAmount.selector);
        book.create(ID, borrower, rp(25_000_001), MONTHS, ATT);
        vm.expectRevert(DirectLoanBook.InvalidAmount.selector);
        book.create(ID, borrower, rp(5_000_000) + 1, MONTHS, ATT);
        vm.stopPrank();
    }

    function test_create_termIsChecked() public {
        vm.startPrank(operator);
        vm.expectRevert(LoanMath.InvalidTerm.selector);
        book.create(ID, borrower, rp(5_000_000), 2, ATT);
        vm.expectRevert(LoanMath.InvalidTerm.selector);
        book.create(ID, borrower, rp(5_000_000), 37, ATT);
        vm.expectRevert(LoanMath.InvalidTerm.selector);
        book.create(ID, borrower, rp(5_000_000), 0, ATT);
        vm.stopPrank();
    }

    function test_create_acceptsTheTermAndPrincipalBounds() public {
        attestations.set(ATT, ID);
        vm.startPrank(operator);
        book.create(ID, borrower, Limits.MIN_PRINCIPAL, Limits.MIN_MONTHS, ATT);
        bytes32 id2 = keccak256("loan-2");
        attestations.set(keccak256("att-2"), id2);
        book.create(id2, borrower, Limits.MAX_PRINCIPAL, Limits.MAX_MONTHS, keccak256("att-2"));
        vm.stopPrank();
        assertEq(book.loanOf(id2).termMonths, 36);
    }

    function test_create_needsAFreshAttestationForThisRequest() public {
        vm.startPrank(operator);
        vm.expectRevert(DirectLoanBook.NoAttestation.selector);
        book.create(ID, borrower, rp(5_000_000), MONTHS, keccak256("other"));
        vm.stopPrank();

        // An attestation recorded for another request does not count.
        attestations.set(keccak256("elsewhere"), keccak256("loan-2"));
        vm.prank(operator);
        vm.expectRevert(DirectLoanBook.NoAttestation.selector);
        book.create(ID, borrower, rp(5_000_000), MONTHS, keccak256("elsewhere"));
    }

    function test_create_remembersTheAttestation() public {
        open(rp(5_000_000));
        assertEq(book.loanOf(ID).attestationId, ATT);
    }

    // ------------------------------------------------------------------ funding

    function test_fund_takesPartialSharesFromManyLenders() public {
        open(rp(5_000_000));
        give(lenderA, rp(2_000_000));
        vm.expectEmit(true, true, false, true, address(book));
        emit Funded(ID, lenderA, rp(2_000_000), rp(2_000_000));
        vm.prank(lenderA);
        book.fund(ID, rp(2_000_000), APR);

        assertEq(book.shareOf(ID, lenderA), rp(2_000_000));
        assertEq(token.balanceOf(address(book)), rp(2_000_000));
        assertEq(uint8(book.loanOf(ID).status), uint8(DirectLoanBook.Status.Open));
        assertEq(token.balanceOf(borrower), 0);
    }

    function test_fund_paysTheBorrowerWhenFull() public {
        open(rp(5_000_000));
        fund(lenderA, rp(3_000_000));

        give(lenderB, rp(2_000_000));
        vm.expectEmit(true, true, false, true, address(book));
        emit Activated(ID, borrower, rp(5_000_000));
        vm.prank(lenderB);
        book.fund(ID, rp(2_000_000), APR);

        DirectLoanBook.Loan memory loan = book.loanOf(ID);
        assertEq(uint8(loan.status), uint8(DirectLoanBook.Status.Active));
        assertEq(loan.startedAt, block.timestamp);
        assertEq(token.balanceOf(borrower), rp(5_000_000));
        assertEq(token.balanceOf(address(book)), 0);
    }

    function test_fund_minimumShareUnlessItIsWhatIsLeft() public {
        open(rp(2_000_000));
        give(lenderA, rp(2_000_000));
        vm.startPrank(lenderA);
        vm.expectRevert(DirectLoanBook.BelowMinimum.selector);
        book.fund(ID, rp(99_999), APR);
        book.fund(ID, rp(1_950_000), APR);
        // Rp50.000 is under the minimum but it is exactly what is left.
        book.fund(ID, rp(50_000), APR);
        vm.stopPrank();
        assertEq(uint8(book.loanOf(ID).status), uint8(DirectLoanBook.Status.Active));
    }

    function test_fund_neverMoreThanIsLeftOrZero() public {
        open(rp(2_000_000));
        give(lenderA, rp(3_000_000));
        vm.startPrank(lenderA);
        vm.expectRevert(DirectLoanBook.ExceedsRemaining.selector);
        book.fund(ID, rp(2_000_001), APR);
        vm.expectRevert(DirectLoanBook.ExceedsRemaining.selector);
        book.fund(ID, 0, APR);
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ the first lender sets the rate

    function test_fund_firstLenderSetsTheRateAndTheTotalDue() public {
        open(rp(5_000_000));
        uint256 expectedDue = dueAt(rp(5_000_000), 750);
        give(lenderA, rp(2_000_000));
        vm.expectEmit(true, true, false, true, address(book));
        emit RateSet(ID, lenderA, 750, expectedDue);
        vm.prank(lenderA);
        book.fund(ID, rp(2_000_000), 750);

        DirectLoanBook.Loan memory loan = book.loanOf(ID);
        assertEq(loan.aprBps, 750);
        assertEq(loan.totalDue, expectedDue);
        assertEq(uint8(loan.status), uint8(DirectLoanBook.Status.Open));
    }

    function test_fund_totalDueIsTheAnnuityOfTheLendersRate() public {
        open(rp(5_000_000));
        fundAt(lenderA, rp(5_000_000), 1200);
        // 1% a month over 4 months, rounded up to the Rupiah each month.
        assertEq(book.loanOf(ID).totalDue, dueAt(rp(5_000_000), 1200));
        assertGt(dueAt(rp(5_000_000), 1200), dueAt(rp(5_000_000), 750));
    }

    function test_fund_aLaterLenderMustJoinAtTheFirstLendersRate() public {
        open(rp(5_000_000));
        fundAt(lenderA, rp(2_000_000), 750);

        give(lenderB, rp(3_000_000));
        vm.startPrank(lenderB);
        vm.expectRevert(DirectLoanBook.RateMismatch.selector);
        book.fund(ID, rp(1_000_000), 900);
        vm.expectRevert(DirectLoanBook.RateMismatch.selector);
        book.fund(ID, rp(1_000_000), 1200);
        // A zero rate is not "whatever the first lender chose".
        vm.expectRevert(DirectLoanBook.RateMismatch.selector);
        book.fund(ID, rp(1_000_000), 0);
        book.fund(ID, rp(3_000_000), 750);
        vm.stopPrank();

        DirectLoanBook.Loan memory loan = book.loanOf(ID);
        assertEq(loan.aprBps, 750);
        assertEq(loan.totalDue, dueAt(rp(5_000_000), 750));
        assertEq(uint8(loan.status), uint8(DirectLoanBook.Status.Active));
    }

    function test_fund_theSameLenderCannotChangeTheRateEither() public {
        open(rp(5_000_000));
        fundAt(lenderA, rp(1_000_000), 750);
        give(lenderA, rp(1_000_000));
        vm.prank(lenderA);
        vm.expectRevert(DirectLoanBook.RateMismatch.selector);
        book.fund(ID, rp(1_000_000), 800);
    }

    function test_fund_firstRateOutsideTheRangeReverts() public {
        open(rp(5_000_000));
        give(lenderA, rp(1_000_000));
        vm.startPrank(lenderA);
        vm.expectRevert(LoanMath.InvalidApr.selector);
        book.fund(ID, rp(1_000_000), 749);
        vm.expectRevert(LoanMath.InvalidApr.selector);
        book.fund(ID, rp(1_000_000), 1201);
        vm.expectRevert(LoanMath.InvalidApr.selector);
        book.fund(ID, rp(1_000_000), 0);
        vm.stopPrank();

        // Nothing was recorded.
        DirectLoanBook.Loan memory loan = book.loanOf(ID);
        assertEq(loan.aprBps, 0);
        assertEq(loan.totalDue, 0);
        assertEq(loan.funded, 0);
    }

    function test_fund_acceptsBothEndsOfTheRateRange() public {
        open(rp(5_000_000));
        fundAt(lenderA, rp(1_000_000), 750);
        assertEq(book.loanOf(ID).aprBps, 750);

        bytes32 second = keccak256("loan-2");
        attestations.set(keccak256("att-2"), second);
        vm.prank(operator);
        book.create(second, borrower, rp(5_000_000), MONTHS, keccak256("att-2"));
        give(lenderB, rp(1_000_000));
        vm.prank(lenderB);
        book.fund(second, rp(1_000_000), 1200);
        assertEq(book.loanOf(second).aprBps, 1200);
    }

    function test_fund_theRateIsPerLoan() public {
        open(rp(5_000_000));
        fundAt(lenderA, rp(1_000_000), 750);

        bytes32 second = keccak256("loan-2");
        attestations.set(keccak256("att-2"), second);
        vm.prank(operator);
        book.create(second, borrower, rp(5_000_000), MONTHS, keccak256("att-2"));
        give(lenderA, rp(1_000_000));
        vm.prank(lenderA);
        book.fund(second, rp(1_000_000), 1100);
        assertEq(book.loanOf(second).aprBps, 1100);
        assertEq(book.loanOf(ID).aprBps, 750);
    }

    function test_fund_aRevertedFirstFundingLeavesTheRateUnset() public {
        open(rp(5_000_000));
        give(lenderA, rp(99_999));
        vm.prank(lenderA);
        vm.expectRevert(DirectLoanBook.BelowMinimum.selector);
        book.fund(ID, rp(99_999), 750);
        assertEq(book.loanOf(ID).aprBps, 0);

        // The next lender is then the one who sets it.
        fundAt(lenderB, rp(1_000_000), 1000);
        assertEq(book.loanOf(ID).aprBps, 1000);
    }

    function test_lendersDue_isZeroBeforeAnyFunding() public {
        open(rp(5_000_000));
        assertEq(book.lendersDue(ID), 0);
        assertEq(book.platformClaimable(ID), 0);
        assertEq(book.claimable(ID, lenderA), 0);
    }

    function test_repay_atTheRateALenderSetSplitsByShareAndPaysThePlatformLast() public {
        uint256 principal = rp(5_000_000);
        open(principal);
        fundAt(lenderA, rp(3_000_000), 750);
        fundAt(lenderB, rp(2_000_000), 750);

        uint256 due = dueAt(principal, 750);
        uint256 interest = due - principal;
        // 1,5 of the 7,5% rate goes to the platform, so lenders net about 6%.
        uint256 platformPart = (interest * 150 + 375) / 750;
        assertEq(book.lendersDue(ID), due - platformPart);

        repay(borrower, due);
        assertEq(uint8(book.loanOf(ID).status), uint8(DirectLoanBook.Status.Repaid));
        assertEq(book.claimable(ID, lenderA), ((due - platformPart) * 3) / 5);
        assertEq(book.claimable(ID, lenderB), ((due - platformPart) * 2) / 5);
        assertEq(book.platformClaimable(ID), platformPart);

        vm.prank(lenderA);
        book.claim(ID);
        vm.prank(lenderB);
        book.claim(ID);
        book.claimPlatform(ID);
        assertEq(token.balanceOf(platform), platformPart);
        assertLe(token.balanceOf(address(book)), 2);
    }

    function testFuzz_anyRateInRangeKeepsTheLoanSolvent(uint16 apr, uint256 shareA) public {
        apr = uint16(bound(apr, Limits.MIN_APR_BPS, Limits.MAX_APR_BPS));
        uint256 principal = rp(5_000_000);
        open(principal);
        shareA = bound(shareA, book.MIN_CONTRIBUTION(), principal - book.MIN_CONTRIBUTION());
        shareA -= shareA % Limits.RUPIAH;
        fundAt(lenderA, shareA, apr);
        fundAt(lenderB, principal - shareA, apr);

        uint256 due = dueAt(principal, apr);
        assertEq(book.loanOf(ID).totalDue, due);
        repay(borrower, due);
        uint256 a = book.claimable(ID, lenderA);
        uint256 b = book.claimable(ID, lenderB);
        assertLe(a + b, book.lendersDue(ID));
        assertGe(a + b + 2, book.lendersDue(ID));
        assertLe(a + b + book.platformClaimable(ID), due);
    }

    function test_fund_borrowerCannotFundTheirOwnLoan() public {
        open(rp(2_000_000));
        give(borrower, rp(2_000_000));
        vm.prank(borrower);
        vm.expectRevert(DirectLoanBook.SelfFunding.selector);
        book.fund(ID, rp(2_000_000), APR);
    }

    function test_fund_closesAfterSevenDays() public {
        open(rp(2_000_000));
        give(lenderA, rp(2_000_000));
        vm.warp(block.timestamp + 7 days);
        vm.prank(lenderA);
        book.fund(ID, rp(100_000), APR); // the last second still counts
        vm.warp(block.timestamp + 1);
        vm.prank(lenderA);
        vm.expectRevert(DirectLoanBook.FundingClosed.selector);
        book.fund(ID, rp(100_000), APR);
    }

    function test_fund_onlyWhileOpen() public {
        active();
        give(lenderA, rp(100_000));
        vm.prank(lenderA);
        vm.expectRevert(abi.encodeWithSelector(DirectLoanBook.WrongStatus.selector, DirectLoanBook.Status.Active));
        book.fund(ID, rp(100_000), APR);

        bytes32 unknown = keccak256("nope");
        vm.prank(lenderA);
        vm.expectRevert(abi.encodeWithSelector(DirectLoanBook.WrongStatus.selector, DirectLoanBook.Status.None));
        book.fund(unknown, rp(100_000), APR);
    }

    // ------------------------------------------------------------------ cancelling

    function test_cancel_borrowerOrOperatorOnly() public {
        open(rp(2_000_000));
        vm.prank(stranger);
        vm.expectRevert(DirectLoanBook.NotAllowed.selector);
        book.cancel(ID);

        vm.expectEmit(true, false, false, false, address(book));
        emit Cancelled(ID);
        vm.prank(borrower);
        book.cancel(ID);
        assertEq(uint8(book.loanOf(ID).status), uint8(DirectLoanBook.Status.Cancelled));
    }

    function test_cancel_operatorMayToo() public {
        open(rp(2_000_000));
        vm.prank(operator);
        book.cancel(ID);
        assertEq(uint8(book.loanOf(ID).status), uint8(DirectLoanBook.Status.Cancelled));
    }

    function test_expire_onlyAfterTheWindow() public {
        open(rp(2_000_000));
        vm.warp(block.timestamp + 7 days);
        vm.prank(stranger);
        vm.expectRevert(DirectLoanBook.FundingStillOpen.selector);
        book.expire(ID);

        vm.warp(block.timestamp + 1);
        vm.prank(stranger);
        book.expire(ID);
        assertEq(uint8(book.loanOf(ID).status), uint8(DirectLoanBook.Status.Cancelled));
    }

    function test_refund_returnsEachLendersShareInFull() public {
        open(rp(5_000_000));
        fund(lenderA, rp(1_234_500));
        fund(lenderB, rp(700_000));
        vm.prank(borrower);
        book.cancel(ID);

        vm.expectEmit(true, true, false, true, address(book));
        emit Refunded(ID, lenderA, rp(1_234_500));
        vm.prank(lenderA);
        book.refund(ID);
        vm.prank(lenderB);
        book.refund(ID);

        assertEq(token.balanceOf(lenderA), rp(1_234_500));
        assertEq(token.balanceOf(lenderB), rp(700_000));
        assertEq(token.balanceOf(address(book)), 0);
    }

    function test_refund_onceOnlyAndOnlyIfCancelled() public {
        open(rp(5_000_000));
        fund(lenderA, rp(1_000_000));
        vm.prank(lenderA);
        vm.expectRevert(abi.encodeWithSelector(DirectLoanBook.WrongStatus.selector, DirectLoanBook.Status.Open));
        book.refund(ID);

        vm.prank(borrower);
        book.cancel(ID);
        vm.startPrank(lenderA);
        book.refund(ID);
        vm.expectRevert(DirectLoanBook.NothingToClaim.selector);
        book.refund(ID);
        vm.stopPrank();
        vm.prank(stranger);
        vm.expectRevert(DirectLoanBook.NothingToClaim.selector);
        book.refund(ID);
    }

    function test_cancelledLoanCannotBeFundedOrRepaid() public {
        open(rp(2_000_000));
        vm.prank(borrower);
        book.cancel(ID);
        give(lenderA, rp(100_000));
        vm.startPrank(lenderA);
        vm.expectRevert(abi.encodeWithSelector(DirectLoanBook.WrongStatus.selector, DirectLoanBook.Status.Cancelled));
        book.fund(ID, rp(100_000), APR);
        vm.expectRevert(abi.encodeWithSelector(DirectLoanBook.WrongStatus.selector, DirectLoanBook.Status.Cancelled));
        book.repay(ID, rp(100_000));
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ repaying and claiming

    function test_repay_splitsByShare() public {
        uint256 due = active();
        uint256 part = due / 4;
        part -= part % Limits.RUPIAH;
        repay(borrower, 0 + part == 0 ? 1 : part);

        // Lenders are owed first; the platform only gets what is above that.
        assertEq(book.platformClaimable(ID), 0);
        uint256 a = book.claimable(ID, lenderA);
        uint256 b = book.claimable(ID, lenderB);
        assertEq(a, (part * 3) / 5);
        assertEq(b, (part * 2) / 5);

        vm.expectEmit(true, true, false, true, address(book));
        emit Claimed(ID, lenderA, a);
        vm.prank(lenderA);
        book.claim(ID);
        assertEq(token.balanceOf(lenderA), a);
        assertEq(book.claimable(ID, lenderA), 0);
    }

    function test_repay_anyoneMayPay() public {
        uint256 due = active();
        repay(stranger, due / 2 - ((due / 2) % Limits.RUPIAH));
        assertGt(book.loanOf(ID).repaid, 0);
    }

    function test_repay_cannotPayMoreThanIsOwed() public {
        uint256 due = active();
        give(borrower, due + 1);
        vm.startPrank(borrower);
        vm.expectRevert(DirectLoanBook.ExceedsRemaining.selector);
        book.repay(ID, due + 1);
        vm.expectRevert(DirectLoanBook.ExceedsRemaining.selector);
        book.repay(ID, 0);
        vm.stopPrank();
    }

    function test_repay_onlyOnARunningLoan() public {
        open(rp(2_000_000));
        give(borrower, rp(1_000));
        vm.prank(borrower);
        vm.expectRevert(abi.encodeWithSelector(DirectLoanBook.WrongStatus.selector, DirectLoanBook.Status.Open));
        book.repay(ID, rp(1_000));
    }

    function test_repay_inFullClosesTheLoanAndPaysLendersBeforeThePlatform() public {
        uint256 due = active();
        uint256 lendersOwed = book.lendersDue(ID);
        assertLt(lendersOwed, due);

        // Pay exactly what lenders are owed: the platform has nothing yet.
        repay(borrower, lendersOwed);
        assertEq(book.platformClaimable(ID), 0);
        assertEq(uint8(book.loanOf(ID).status), uint8(DirectLoanBook.Status.Active));

        give(borrower, due - lendersOwed);
        vm.expectEmit(true, false, false, false, address(book));
        emit Closed(ID);
        vm.prank(borrower);
        book.repay(ID, due - lendersOwed);
        assertEq(uint8(book.loanOf(ID).status), uint8(DirectLoanBook.Status.Repaid));
        assertEq(book.platformClaimable(ID), due - lendersOwed);

        vm.prank(lenderA);
        book.claim(ID);
        vm.prank(lenderB);
        book.claim(ID);
        vm.expectEmit(true, true, false, true, address(book));
        emit PlatformClaimed(ID, platform, due - lendersOwed);
        vm.prank(stranger);
        book.claimPlatform(ID);

        assertEq(token.balanceOf(platform), due - lendersOwed);
        assertApproxEqAbs(token.balanceOf(lenderA), (lendersOwed * 3) / 5, 1);
        assertApproxEqAbs(token.balanceOf(lenderB), (lendersOwed * 2) / 5, 1);
        // At most one unit per lender is left behind by rounding down.
        assertLe(token.balanceOf(address(book)), 2);
        assertEq(book.platformClaimable(ID), 0);
    }

    function test_platformShareMatchesTheRatePart() public {
        uint256 due = active();
        uint256 interest = due - rp(5_000_000);
        // 1,5 of the 9% rate goes to the platform.
        uint256 expected = (interest * 150 + APR / 2) / APR;
        assertEq(due - book.lendersDue(ID), expected);
    }

    function test_claim_nothingBeforeAnyRepayment() public {
        active();
        vm.prank(lenderA);
        vm.expectRevert(DirectLoanBook.NothingToClaim.selector);
        book.claim(ID);
        vm.prank(stranger);
        vm.expectRevert(DirectLoanBook.NothingToClaim.selector);
        book.claim(ID);
        vm.expectRevert(DirectLoanBook.NothingToClaim.selector);
        book.claimPlatform(ID);
    }

    function test_claim_openLoanHasNothingToTake() public {
        open(rp(2_000_000));
        fund(lenderA, rp(500_000));
        assertEq(book.claimable(ID, lenderA), 0);
    }

    function test_claim_unknownLoanReverts() public {
        vm.expectRevert(DirectLoanBook.NoSuchLoan.selector);
        book.claimable(keccak256("nope"), lenderA);
    }

    function test_claim_takingTwiceInStepsNeverPaysTooMuch() public {
        uint256 due = active();
        uint256 half = due / 2 - ((due / 2) % Limits.RUPIAH);
        repay(borrower, half);
        vm.prank(lenderA);
        book.claim(ID);
        repay(borrower, due - half);
        vm.prank(lenderA);
        book.claim(ID);
        assertLe(token.balanceOf(lenderA), (book.lendersDue(ID) * 3) / 5);
        assertGe(token.balanceOf(lenderA) + 1, (book.lendersDue(ID) * 3) / 5);
    }

    // ------------------------------------------------------------------ default

    function test_markDefault_onlyAfterNinetyDaysLate() public {
        active();
        uint256 start = block.timestamp;
        // The first installment is due after a month (30 days); ninety days late is a month plus ninety days.
        vm.warp(start + 30 days + 90 days);
        vm.expectRevert(DirectLoanBook.NotInDefault.selector);
        book.markDefault(ID);

        vm.warp(start + 30 days + 91 days);
        vm.expectEmit(true, false, false, true, address(book));
        emit Defaulted(ID, 0, book.loanOf(ID).totalDue);
        vm.prank(stranger);
        book.markDefault(ID);
        assertEq(uint8(book.loanOf(ID).status), uint8(DirectLoanBook.Status.Defaulted));
    }

    function test_markDefault_aLoanThatIsPayingIsNotInDefault() public {
        uint256 due = active();
        uint256 start = block.timestamp;
        // Two installments paid: the third falls due at three months (90 days).
        repay(borrower, (due * 2) / 4);
        vm.warp(start + 90 days + 30 days);
        vm.expectRevert(DirectLoanBook.NotInDefault.selector);
        book.markDefault(ID);
    }

    function test_markDefault_onlyAnActiveLoan() public {
        open(rp(2_000_000));
        vm.expectRevert(abi.encodeWithSelector(DirectLoanBook.WrongStatus.selector, DirectLoanBook.Status.Open));
        book.markDefault(ID);
    }

    function test_default_whatIsRepaidLaterIsStillSharedAndCanCloseTheLoan() public {
        uint256 due = active();
        vm.warp(block.timestamp + 30 days + 91 days);
        book.markDefault(ID);

        uint256 part = due / 2 - ((due / 2) % Limits.RUPIAH);
        repay(borrower, part);
        assertEq(book.claimable(ID, lenderA), (part * 3) / 5);

        repay(borrower, due - part);
        assertEq(uint8(book.loanOf(ID).status), uint8(DirectLoanBook.Status.Repaid));
    }

    // ------------------------------------------------------------------ properties

    /// @dev However the loan is funded and however much is repaid, lenders together can never take more than
    ///      they are owed or more than was repaid, and the contract always holds enough to pay them.
    function testFuzz_claimsNeverExceedWhatWasRepaid(uint256 firstShare, uint256 repayment) public {
        uint256 principal = rp(5_000_000);
        uint256 due = open(principal);
        firstShare = bound(firstShare, book.MIN_CONTRIBUTION(), principal - book.MIN_CONTRIBUTION());
        firstShare -= firstShare % Limits.RUPIAH;
        fund(lenderA, firstShare);
        fund(lenderB, principal - firstShare);

        repayment = bound(repayment, 1, due);
        repayment -= repayment % Limits.RUPIAH;
        if (repayment == 0) repayment = Limits.RUPIAH;
        repay(borrower, repayment);

        uint256 owedToLenders = book.lendersDue(ID);
        uint256 a = book.claimable(ID, lenderA);
        uint256 b = book.claimable(ID, lenderB);
        uint256 cap = repayment < owedToLenders ? repayment : owedToLenders;
        assertLe(a + b, cap);
        // Rounding down loses at most one unit per lender.
        assertGe(a + b + 2, cap);
        assertLe(a + b + book.platformClaimable(ID), repayment);
        assertGe(token.balanceOf(address(book)), a + b + book.platformClaimable(ID));
    }

    function testFuzz_refundsReturnExactlyWhatWasFunded(uint256 shareA, uint256 shareB) public {
        uint256 principal = rp(5_000_000);
        open(principal);
        shareA = bound(shareA, book.MIN_CONTRIBUTION(), principal / 2);
        shareB = bound(shareB, book.MIN_CONTRIBUTION(), principal / 2 - 1);
        fund(lenderA, shareA);
        fund(lenderB, shareB);
        vm.prank(borrower);
        book.cancel(ID);
        vm.prank(lenderA);
        book.refund(ID);
        vm.prank(lenderB);
        book.refund(ID);
        assertEq(token.balanceOf(lenderA), shareA);
        assertEq(token.balanceOf(lenderB), shareB);
        assertEq(token.balanceOf(address(book)), 0);
    }
}
