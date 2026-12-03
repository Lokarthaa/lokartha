// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {InvoiceBook} from "../src/InvoiceBook.sol";
import {LokarthaCreditSFT} from "../src/LokarthaCreditSFT.sol";
import {MockIDRX} from "../src/MockIDRX.sol";
import {IPoolRegistry} from "../src/interfaces/IPoolRegistry.sol";
import {IRoleRegistry} from "../src/interfaces/IRoleRegistry.sol";
import {IERC3525} from "../src/interfaces/IERC3525.sol";
import {Limits, Roles} from "../src/types/LokarthaTypes.sol";
import {MockPoolRegistry} from "./utils/MockPoolRegistry.sol";
import {StubAttestations} from "./DirectLoanBook.t.sol";

contract InvoiceBookTest is Test {
    MockIDRX internal token;
    MockPoolRegistry internal registry;
    StubAttestations internal attestations;
    LokarthaCreditSFT internal shares;
    InvoiceBook internal book;

    address internal deployer = makeAddr("deployer");
    address internal bridge = makeAddr("bridge");
    address internal operator = makeAddr("operator");
    address internal platform = makeAddr("platform");
    address internal borrower = makeAddr("borrower");
    address internal lenderA = makeAddr("lenderA");
    address internal lenderB = makeAddr("lenderB");
    address internal buyer = makeAddr("buyer");
    address internal stranger = makeAddr("stranger");

    bytes32 internal constant ID = keccak256("invoice-1");
    bytes32 internal constant ATT = keccak256("attestation-1");
    uint16 internal constant APR = 1_200;
    uint16 internal constant DAYS = 60;
    uint256 internal refs;

    function setUp() public {
        token = new MockIDRX(deployer);
        registry = new MockPoolRegistry();
        registry.setRole(Roles.BRIDGE, bridge, true);
        registry.setRole(Roles.OPERATOR, operator, true);
        vm.prank(deployer);
        token.setRegistry(IPoolRegistry(address(registry)));
        attestations = new StubAttestations();
        attestations.set(ATT, ID);
        shares = new LokarthaCreditSFT(address(this));
        book = new InvoiceBook(token, IRoleRegistry(address(registry)), platform, attestations, shares);
        shares.initialize(address(book));
    }

    function rp(uint256 rupiah) internal pure returns (uint256) {
        return rupiah * Limits.RUPIAH;
    }

    function give(address to, uint256 amount) internal {
        vm.prank(bridge);
        token.mintToWallet(to, amount, bytes32(++refs));
        vm.prank(to);
        token.approve(address(book), type(uint256).max);
    }

    function open() internal returns (uint256 due) {
        due = book.ceilingDue(rp(20_000_000), APR, DAYS);
        vm.prank(operator);
        book.create(ID, borrower, rp(20_000_000), APR, DAYS, due, ATT);
    }

    function fund(address lender, uint256 amount) internal returns (uint256 tokenId) {
        give(lender, amount);
        vm.prank(lender);
        tokenId = book.fund(ID, amount);
    }

    /// @dev Rp20M advance, Rp12M by A (token 1) and Rp8M by B (token 2).
    function active() internal returns (uint256 due, uint256 a, uint256 b) {
        due = open();
        a = fund(lenderA, rp(12_000_000));
        b = fund(lenderB, rp(8_000_000));
    }

    function repay(uint256 amount) internal {
        give(buyer, amount);
        vm.prank(buyer);
        book.repay(ID, amount);
    }

    // ------------------------------------------------------------------ create and fund

    function test_create_boundsTheTermsAndNeedsTheAttestation() public {
        uint256 ok = book.ceilingDue(rp(20_000_000), APR, DAYS);
        vm.startPrank(operator);
        vm.expectRevert(InvoiceBook.InvalidAmount.selector);
        book.create(ID, borrower, rp(1_000_000), APR, DAYS, rp(1_100_000), ATT); // advance too small
        vm.expectRevert(InvoiceBook.InvalidAmount.selector);
        book.create(ID, borrower, rp(20_000_000), APR, 10, ok, ATT); // term too short
        vm.expectRevert(InvoiceBook.InvalidAmount.selector);
        book.create(ID, borrower, rp(20_000_000), APR, DAYS, ok + Limits.RUPIAH, ATT); // above ceiling
        vm.expectRevert(InvoiceBook.NoAttestation.selector);
        book.create(ID, borrower, rp(20_000_000), APR, DAYS, ok, keccak256("none"));
        vm.stopPrank();

        vm.prank(stranger);
        vm.expectRevert(InvoiceBook.NotOperator.selector);
        book.create(ID, borrower, rp(20_000_000), APR, DAYS, ok, ATT);

        vm.prank(operator);
        book.create(ID, borrower, rp(20_000_000), APR, DAYS, ok, ATT);
        vm.prank(operator);
        vm.expectRevert(InvoiceBook.InvoiceExists.selector);
        book.create(ID, borrower, rp(20_000_000), APR, DAYS, ok, ATT);
    }

    function test_fund_givesAShareTokenAndPaysOutWhenFull() public {
        open();
        uint256 a = fund(lenderA, rp(12_000_000));
        assertEq(shares.ownerOf(a), lenderA);
        assertEq(shares.balanceOf(a), rp(12_000_000));
        assertEq(shares.slotOf(a), uint256(ID));
        assertEq(token.balanceOf(borrower), 0);

        fund(lenderB, rp(8_000_000));
        assertEq(token.balanceOf(borrower), rp(20_000_000));
        assertEq(uint8(book.invoiceOf(ID).status), uint8(InvoiceBook.Status.Active));
    }

    function test_fund_limits() public {
        open();
        give(borrower, rp(1_000_000));
        vm.prank(borrower);
        vm.expectRevert(InvoiceBook.SelfFunding.selector);
        book.fund(ID, rp(1_000_000));

        give(lenderA, rp(30_000_000));
        vm.startPrank(lenderA);
        vm.expectRevert(InvoiceBook.BelowMinimum.selector);
        book.fund(ID, rp(99_999));
        vm.expectRevert(InvoiceBook.ExceedsRemaining.selector);
        book.fund(ID, rp(20_000_001));
        vm.stopPrank();

        vm.warp(block.timestamp + 7 days + 1);
        vm.prank(lenderA);
        vm.expectRevert(InvoiceBook.FundingClosed.selector);
        book.fund(ID, rp(1_000_000));
    }

    // ------------------------------------------------------------------ refunds

    function test_expired_eachHolderGetsTheirShareBack() public {
        open();
        uint256 a = fund(lenderA, rp(5_000_000));
        vm.expectRevert(InvoiceBook.FundingStillOpen.selector);
        book.expire(ID);
        vm.warp(block.timestamp + 7 days + 1);
        book.expire(ID);

        vm.prank(stranger);
        vm.expectRevert(InvoiceBook.NotAllowed.selector);
        book.refund(a);
        vm.prank(lenderA);
        book.refund(a);
        assertEq(token.balanceOf(lenderA), rp(5_000_000));
        assertEq(token.balanceOf(address(book)), 0);
        vm.expectRevert();
        shares.ownerOf(a);
    }

    function test_cancel_byBorrowerOrOperatorOnly() public {
        open();
        vm.prank(stranger);
        vm.expectRevert(InvoiceBook.NotAllowed.selector);
        book.cancel(ID);
        vm.prank(borrower);
        book.cancel(ID);
        assertEq(uint8(book.invoiceOf(ID).status), uint8(InvoiceBook.Status.Cancelled));
    }

    function test_refund_notWhileOpenOrActive() public {
        open();
        uint256 a = fund(lenderA, rp(5_000_000));
        vm.prank(lenderA);
        vm.expectRevert(abi.encodeWithSelector(InvoiceBook.WrongStatus.selector, InvoiceBook.Status.Open));
        book.refund(a);
    }

    // ------------------------------------------------------------------ paying back

    function test_repay_inFullPaysLendersFirstThenThePlatform() public {
        (uint256 due, uint256 a, uint256 b) = active();
        uint256 lenders = book.lendersDue(ID);
        assertLt(lenders, due);

        repay(lenders);
        assertEq(book.platformClaimable(ID), 0);
        assertApproxEqAbs(book.claimable(a), lenders * 12 / 20, 1);
        assertApproxEqAbs(book.claimable(b), lenders * 8 / 20, 1);

        repay(due - lenders);
        assertEq(uint8(book.invoiceOf(ID).status), uint8(InvoiceBook.Status.Repaid));
        assertEq(book.platformClaimable(ID), due - lenders);

        book.claim(a);
        book.claim(b);
        book.claimPlatform(ID);
        assertApproxEqAbs(token.balanceOf(lenderA) + token.balanceOf(lenderB), lenders, 2);
        assertEq(token.balanceOf(platform), due - lenders);
        assertLe(token.balanceOf(address(book)), 2);
    }

    function test_repay_partialGoesToLendersFirst() public {
        (, uint256 a,) = active();
        repay(rp(1_000_000));
        assertEq(book.platformClaimable(ID), 0);
        assertApproxEqAbs(book.claimable(a), rp(600_000), 1);
    }

    function test_repay_notMoreThanDue() public {
        (uint256 due,,) = active();
        give(buyer, due + 1);
        vm.prank(buyer);
        vm.expectRevert(InvoiceBook.ExceedsRemaining.selector);
        book.repay(ID, due + 1);
    }

    function test_claim_nothingToClaim() public {
        (,, uint256 b) = active();
        vm.expectRevert(InvoiceBook.NothingToClaim.selector);
        book.claim(b);
    }

    function test_default_afterNinetyDaysLateAndPaymentsStillShare() public {
        (uint256 due, uint256 a,) = active();
        vm.expectRevert(InvoiceBook.NotInDefault.selector);
        book.markDefault(ID);
        uint256 start = book.invoiceOf(ID).startedAt;
        vm.warp(start + (uint256(DAYS) + 90) * 1 days);
        vm.expectRevert(InvoiceBook.NotInDefault.selector);
        book.markDefault(ID);
        vm.warp(start + (uint256(DAYS) + 91) * 1 days);
        book.markDefault(ID);
        assertEq(uint8(book.invoiceOf(ID).status), uint8(InvoiceBook.Status.Defaulted));

        repay(due / 2);
        assertGt(book.claimable(a), 0);
    }

    // ------------------------------------------------------------------ moving shares

    function test_sellingAWholeToken_paysTheOldHolderUpToThen() public {
        (uint256 due, uint256 a,) = active();
        repay(rp(2_000_000));
        uint256 owed = book.claimable(a);
        assertGt(owed, 0);

        vm.prank(lenderA);
        shares.transferFrom(lenderA, stranger, a);
        assertEq(token.balanceOf(lenderA), owed);
        assertEq(book.claimable(a), 0);

        // What is repaid later goes to the new holder.
        repay(due - rp(2_000_000));
        book.claim(a);
        assertGt(token.balanceOf(stranger), 0);
        assertEq(token.balanceOf(lenderA), owed);
    }

    function test_splittingValue_keepsEachPartsEarnings() public {
        (uint256 due, uint256 a,) = active();
        repay(rp(2_000_000));
        uint256 before = book.claimable(a);

        vm.prank(lenderA);
        uint256 child = shares.transferFrom(a, stranger, rp(3_000_000));
        // Earned so far was paid to A when the value moved.
        assertEq(token.balanceOf(lenderA), before);
        assertEq(shares.balanceOf(a), rp(9_000_000));
        assertEq(shares.balanceOf(child), rp(3_000_000));
        assertEq(shares.slotOf(child), uint256(ID));
        assertEq(book.claimable(a), 0);
        assertEq(book.claimable(child), 0);

        // The rest is shared by the new values: 9M and 3M of 12M held by lender A's two tokens.
        repay(due - rp(2_000_000));
        uint256 lenders = book.lendersDue(ID);
        uint256 rest = lenders - rp(2_000_000);
        assertApproxEqAbs(book.claimable(a), rest * 9 / 20, 2);
        assertApproxEqAbs(book.claimable(child), rest * 3 / 20, 2);
    }

    function test_mergingValue_paysBothFirst() public {
        (, uint256 a, uint256 b) = active();
        repay(rp(2_000_000));
        uint256 owedA = book.claimable(a);
        uint256 owedB = book.claimable(b);

        // Same holder merges two tokens; the other token must belong to the caller or be approved, so A buys B's.
        vm.prank(lenderB);
        shares.transferFrom(lenderB, lenderA, b);
        vm.prank(lenderA);
        shares.transferFrom(b, a, rp(8_000_000));
        assertEq(shares.balanceOf(a), rp(20_000_000));
        assertEq(token.balanceOf(lenderB), owedB);
        assertEq(token.balanceOf(lenderA), owedA);
    }

    function test_valueMoves_onlyWithinASlot() public {
        (, uint256 a,) = active();
        bytes32 other = keccak256("invoice-2");
        attestations.set(keccak256("att-2"), other);
        uint256 otherDue = book.ceilingDue(rp(20_000_000), APR, DAYS);
        vm.prank(operator);
        book.create(other, borrower, rp(20_000_000), APR, DAYS, otherDue, keccak256("att-2"));
        give(lenderA, rp(1_000_000));
        vm.prank(lenderA);
        uint256 t = book.fund(other, rp(1_000_000));

        vm.prank(lenderA);
        vm.expectRevert(LokarthaCreditSFT.SlotMismatch.selector);
        shares.transferFrom(a, t, rp(1));
    }

    function test_valueAllowance_letsAnOperatorMoveLessThanApproved() public {
        (,, uint256 b) = active();
        vm.prank(lenderB);
        shares.approve(b, stranger, rp(1_000_000));
        assertEq(shares.allowance(b, stranger), rp(1_000_000));

        vm.prank(stranger);
        shares.transferFrom(b, stranger, rp(400_000));
        assertEq(shares.allowance(b, stranger), rp(600_000));

        vm.prank(stranger);
        vm.expectRevert(LokarthaCreditSFT.NotApproved.selector);
        shares.transferFrom(b, stranger, rp(600_001));
    }

    function test_onlyTheBookMintsAndBurns() public {
        vm.prank(stranger);
        vm.expectRevert(LokarthaCreditSFT.NotBook.selector);
        shares.mint(stranger, 1, 1);
        vm.prank(stranger);
        vm.expectRevert(LokarthaCreditSFT.NotBook.selector);
        shares.burn(1);
    }

    function test_theBookIsWiredOnce() public {
        vm.expectRevert(LokarthaCreditSFT.AlreadyInitialized.selector);
        shares.initialize(stranger);
        vm.prank(stranger);
        vm.expectRevert(LokarthaCreditSFT.NotDeployer.selector);
        shares.initialize(stranger);
    }

    function test_theLedgerHooksAreOnlyForTheToken() public {
        vm.expectRevert(InvoiceBook.NotShares.selector);
        book.beforeTokenMove(1);
        vm.expectRevert(InvoiceBook.NotShares.selector);
        book.beforeValueMove(1, 2);
        vm.expectRevert(InvoiceBook.NotShares.selector);
        book.afterValueMove(1, 2);
    }

    function test_tokenAnnouncesErc3525() public view {
        assertTrue(shares.supportsInterface(0xd5358140));
        assertTrue(shares.supportsInterface(type(IERC3525).interfaceId));
        assertTrue(shares.supportsInterface(0x80ac58cd)); // ERC-721
        assertEq(shares.valueDecimals(), 2);
    }

    // ------------------------------------------------------------------ platform

    function test_platformIsPaidOnlyAboveWhatLendersAreOwed() public {
        (uint256 due,,) = active();
        uint256 lenders = book.lendersDue(ID);
        repay(lenders - 1);
        assertEq(book.platformClaimable(ID), 0);
        vm.expectRevert(InvoiceBook.NothingToClaim.selector);
        book.claimPlatform(ID);
        repay(due - lenders + 1);
        assertEq(book.platformClaimable(ID), due - lenders);
    }

    // ------------------------------------------------------------------ fuzz

    /// @dev Whatever is repaid and however a share is split, nobody is paid more than the book holds and the
    ///      lenders together never receive more than they are owed.
    function testFuzz_splitThenRepay_neverOverpays(uint256 splitRp, uint256 paidRp) public {
        (uint256 due, uint256 a, uint256 b) = active();
        splitRp = bound(splitRp, 1, 11_999_999);
        paidRp = bound(paidRp, 1, due / Limits.RUPIAH);

        vm.prank(lenderA);
        uint256 child = shares.transferFrom(a, stranger, rp(splitRp));
        repay(paidRp * Limits.RUPIAH);

        uint256 owed = book.claimable(a) + book.claimable(b) + book.claimable(child);
        assertLe(owed, book.lendersDue(ID));
        assertLe(owed + book.platformClaimable(ID), paidRp * Limits.RUPIAH + token.balanceOf(lenderA));
        assertLe(owed + book.platformClaimable(ID), token.balanceOf(address(book)));
    }
}
