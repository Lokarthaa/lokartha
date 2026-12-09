// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {DirectLoanBook} from "../src/DirectLoanBook.sol";
import {InvoiceBook} from "../src/InvoiceBook.sol";
import {LokarthaCreditSFT} from "../src/LokarthaCreditSFT.sol";
import {MockIDRX} from "../src/MockIDRX.sol";
import {Authorization} from "../src/interfaces/IERC3009.sol";
import {IPoolRegistry} from "../src/interfaces/IPoolRegistry.sol";
import {IRoleRegistry} from "../src/interfaces/IRoleRegistry.sol";
import {LoanMath} from "../src/libraries/LoanMath.sol";
import {Limits, Roles} from "../src/types/LokarthaTypes.sol";
import {MockPoolRegistry} from "./utils/MockPoolRegistry.sol";
import {StubAttestations} from "./DirectLoanBook.t.sol";

/// @dev A smart wallet (EIP-1271) whose owner key signs for it.
contract OwnedWallet {
    address public immutable owner;

    constructor(address owner_) {
        owner = owner_;
    }

    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        return ECDSA.recover(hash, signature) == owner ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }
}

/// @notice The saldo lives in each user's wallet; users only sign and the relayer sends.
contract WalletAuthorizationTest is Test {
    MockIDRX internal token;
    MockPoolRegistry internal registry;
    StubAttestations internal attestations;
    DirectLoanBook internal book;
    LokarthaCreditSFT internal shares;
    InvoiceBook internal invoices;

    address internal deployer = makeAddr("deployer");
    address internal bridge = makeAddr("bridge");
    address internal operator = makeAddr("operator");
    address internal platform = makeAddr("platform");
    address internal relayer = makeAddr("relayer");
    address internal borrower;
    uint256 internal borrowerKey;
    address internal lender;
    uint256 internal lenderKey;
    address internal other = makeAddr("other");

    bytes32 internal constant ID = keccak256("loan-1");
    bytes32 internal constant ID2 = keccak256("loan-2");
    bytes32 internal constant INV = keccak256("invoice-1");
    bytes32 internal constant ATT = keccak256("attestation-1");
    bytes32 internal constant ATT2 = keccak256("attestation-2");
    bytes32 internal constant ATT3 = keccak256("attestation-3");
    uint16 internal constant APR = 900;
    uint8 internal constant MONTHS = 4;
    uint256 internal refs;

    function setUp() public {
        (borrower, borrowerKey) = makeAddrAndKey("borrower");
        (lender, lenderKey) = makeAddrAndKey("lender");
        token = new MockIDRX(deployer);
        registry = new MockPoolRegistry();
        registry.setRole(Roles.BRIDGE, bridge, true);
        registry.setRole(Roles.OPERATOR, operator, true);
        vm.prank(deployer);
        token.setRegistry(IPoolRegistry(address(registry)));
        attestations = new StubAttestations();
        attestations.set(ATT, ID);
        attestations.set(ATT2, ID2);
        attestations.set(ATT3, INV);
        book = new DirectLoanBook(token, IRoleRegistry(address(registry)), platform, attestations);
        shares = new LokarthaCreditSFT(address(this));
        invoices = new InvoiceBook(token, IRoleRegistry(address(registry)), platform, attestations, shares);
        shares.initialize(address(invoices));
        vm.warp(1_000_000);
    }

    // ------------------------------------------------------------------ helpers

    function rp(uint256 rupiah) internal pure returns (uint256) {
        return rupiah * Limits.RUPIAH;
    }

    /// @dev A top-up: the bridge mints into the wallet. No approval, no gas from the user.
    function topUp(address to, uint256 amount) internal {
        vm.prank(bridge);
        token.mintToWallet(to, amount, bytes32(++refs));
    }

    function digest(bytes32 structHash) internal view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", token.DOMAIN_SEPARATOR(), structHash));
    }

    function sign(uint256 key, bytes32 structHash) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest(structHash));
        return abi.encodePacked(r, s, v);
    }

    function signTransfer(uint256 key, bytes32 typehash, address from, address to, uint256 value, bytes32 nonce)
        internal
        view
        returns (bytes memory)
    {
        return sign(
            key, keccak256(abi.encode(typehash, from, to, value, block.timestamp - 1, block.timestamp + 1 hours, nonce))
        );
    }

    /// @dev What the lender signs to fund or repay through a book: a receive to the book, bound to the action.
    function bookAuth(uint256 key, address from, address target, uint256 value, bytes32 nonce, bytes32 salt)
        internal
        view
        returns (Authorization memory)
    {
        return Authorization({
            validAfter: block.timestamp - 1,
            validBefore: block.timestamp + 1 hours,
            salt: salt,
            signature: signTransfer(key, token.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(), from, target, value, nonce)
        });
    }

    function openLoan(bytes32 id, bytes32 att, uint256 principal) internal {
        vm.prank(operator);
        book.create(id, borrower, principal, MONTHS, att);
    }

    function fundSigned(bytes32 id, uint256 amount, bytes32 salt) internal {
        Authorization memory auth =
            bookAuth(lenderKey, lender, address(book), amount, book.fundNonce(id, APR, salt), salt);
        vm.prank(relayer);
        book.fundWithAuthorization(id, lender, amount, APR, auth);
    }

    // ------------------------------------------------------------------ token: EIP-3009 and permit

    function test_transferWithAuthorization_movesTheSaldoWithoutGasFromTheHolder() public {
        topUp(lender, rp(500_000));
        bytes32 nonce = keccak256("pay-supplier-1");
        bytes memory sig =
            signTransfer(lenderKey, token.TRANSFER_WITH_AUTHORIZATION_TYPEHASH(), lender, other, rp(200_000), nonce);

        vm.prank(relayer);
        token.transferWithAuthorization(
            lender, other, rp(200_000), block.timestamp - 1, block.timestamp + 1 hours, nonce, sig
        );

        assertEq(token.balanceOf(lender), rp(300_000));
        assertEq(token.balanceOf(other), rp(200_000));
        assertTrue(token.authorizationState(lender, nonce));
    }

    function test_transferWithAuthorization_cannotBeReplayedOrForged() public {
        topUp(lender, rp(500_000));
        bytes32 nonce = keccak256("n");
        bytes memory sig =
            signTransfer(lenderKey, token.TRANSFER_WITH_AUTHORIZATION_TYPEHASH(), lender, other, rp(100_000), nonce);
        uint256 a = block.timestamp - 1;
        uint256 b = block.timestamp + 1 hours;

        // Another amount than signed.
        vm.expectRevert(MockIDRX.InvalidSignature.selector);
        token.transferWithAuthorization(lender, other, rp(200_000), a, b, nonce, sig);
        // Someone else's key.
        bytes memory forged =
            signTransfer(borrowerKey, token.TRANSFER_WITH_AUTHORIZATION_TYPEHASH(), lender, other, rp(100_000), nonce);
        vm.expectRevert(MockIDRX.InvalidSignature.selector);
        token.transferWithAuthorization(lender, other, rp(100_000), a, b, nonce, forged);

        token.transferWithAuthorization(lender, other, rp(100_000), a, b, nonce, sig);
        vm.expectRevert(MockIDRX.AuthorizationAlreadyUsed.selector);
        token.transferWithAuthorization(lender, other, rp(100_000), a, b, nonce, sig);
    }

    function test_transferWithAuthorization_respectsItsTimeWindow() public {
        topUp(lender, rp(100_000));
        bytes32 nonce = keccak256("n");
        uint256 a = vm.getBlockTimestamp() + 10;
        uint256 b = vm.getBlockTimestamp() + 100;
        bytes memory sig = sign(
            lenderKey,
            keccak256(abi.encode(token.TRANSFER_WITH_AUTHORIZATION_TYPEHASH(), lender, other, rp(1), a, b, nonce))
        );
        vm.expectRevert(MockIDRX.AuthorizationNotYetValid.selector);
        token.transferWithAuthorization(lender, other, rp(1), a, b, nonce, sig);
        vm.warp(b);
        vm.expectRevert(MockIDRX.AuthorizationExpired.selector);
        token.transferWithAuthorization(lender, other, rp(1), a, b, nonce, sig);
    }

    function test_receiveWithAuthorization_onlyThePayeeMaySendIt() public {
        topUp(lender, rp(100_000));
        bytes32 nonce = keccak256("n");
        bytes memory sig =
            signTransfer(lenderKey, token.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(), lender, other, rp(100_000), nonce);
        vm.prank(relayer);
        vm.expectRevert(MockIDRX.CallerNotPayee.selector);
        token.receiveWithAuthorization(
            lender, other, rp(100_000), block.timestamp - 1, block.timestamp + 1 hours, nonce, sig
        );
        vm.prank(other);
        token.receiveWithAuthorization(
            lender, other, rp(100_000), block.timestamp - 1, block.timestamp + 1 hours, nonce, sig
        );
        assertEq(token.balanceOf(other), rp(100_000));
    }

    function test_cancelAuthorization_stopsAnUnusedMessage() public {
        topUp(lender, rp(100_000));
        bytes32 nonce = keccak256("n");
        bytes memory sig =
            signTransfer(lenderKey, token.TRANSFER_WITH_AUTHORIZATION_TYPEHASH(), lender, other, rp(100_000), nonce);
        token.cancelAuthorization(
            lender, nonce, sign(lenderKey, keccak256(abi.encode(token.CANCEL_AUTHORIZATION_TYPEHASH(), lender, nonce)))
        );
        vm.expectRevert(MockIDRX.AuthorizationAlreadyUsed.selector);
        token.transferWithAuthorization(
            lender, other, rp(100_000), block.timestamp - 1, block.timestamp + 1 hours, nonce, sig
        );
    }

    function test_permit_approvesOnASignature() public {
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)"),
                lender,
                address(book),
                rp(1_000),
                token.nonces(lender),
                deadline
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(lenderKey, digest(structHash));
        vm.prank(relayer);
        token.permit(lender, address(book), rp(1_000), deadline, v, r, s);
        assertEq(token.allowance(lender, address(book)), rp(1_000));
    }

    function test_smartWallet_signsThroughEip1271() public {
        OwnedWallet wallet = new OwnedWallet(lender);
        topUp(address(wallet), rp(100_000));
        bytes32 nonce = keccak256("n");
        bytes memory sig = signTransfer(
            lenderKey, token.TRANSFER_WITH_AUTHORIZATION_TYPEHASH(), address(wallet), other, rp(100_000), nonce
        );
        vm.prank(relayer);
        token.transferWithAuthorization(
            address(wallet), other, rp(100_000), block.timestamp - 1, block.timestamp + 1 hours, nonce, sig
        );
        assertEq(token.balanceOf(other), rp(100_000));
    }

    // ------------------------------------------------------------------ token: signed cash-out

    function test_redeemWithAuthorization_burnsForAPayoutAndCanBeReversed() public {
        topUp(lender, rp(300_000));
        bytes32 nonce = keccak256("withdraw-1");
        uint256 a = block.timestamp - 1;
        uint256 b = block.timestamp + 1 hours;
        bytes memory sig = sign(
            lenderKey,
            keccak256(abi.encode(token.REDEEM_WITH_AUTHORIZATION_TYPEHASH(), lender, rp(250_000), a, b, nonce))
        );

        vm.prank(relayer);
        bytes32 rid = token.redeemWithAuthorization(lender, rp(250_000), a, b, nonce, sig);
        assertEq(token.balanceOf(lender), rp(50_000));
        (address holder, uint256 amount, MockIDRX.RedemptionStatus status) = token.redemptionOf(rid);
        assertEq(holder, lender);
        assertEq(amount, rp(250_000));
        assertEq(uint8(status), uint8(MockIDRX.RedemptionStatus.Pending));

        // The payout failed: the bridge gives the tokens back.
        vm.prank(bridge);
        token.reverseRedemption(rid);
        assertEq(token.balanceOf(lender), rp(300_000));

        vm.expectRevert(MockIDRX.AuthorizationAlreadyUsed.selector);
        token.redeemWithAuthorization(lender, rp(250_000), a, b, nonce, sig);
    }

    // ------------------------------------------------------------------ DirectLoanBook

    function test_direct_fundWithAuthorization_creditsTheSignerAndPaysTheBorrower() public {
        openLoan(ID, ATT, rp(2_000_000));
        topUp(lender, rp(2_000_000));
        fundSigned(ID, rp(2_000_000), keccak256("s1"));

        assertEq(book.shareOf(ID, lender), rp(2_000_000));
        assertEq(book.shareOf(ID, relayer), 0);
        assertEq(token.balanceOf(lender), 0);
        // Full: the principal lands in the borrower's wallet, which is their saldo.
        assertEq(token.balanceOf(borrower), rp(2_000_000));
        assertEq(uint8(book.loanOf(ID).status), uint8(DirectLoanBook.Status.Active));
    }

    function test_direct_aFundingSignatureCannotFundAnotherLoanOrRepay() public {
        openLoan(ID, ATT, rp(2_000_000));
        openLoan(ID2, ATT2, rp(2_000_000));
        topUp(lender, rp(4_000_000));
        bytes32 salt = keccak256("s1");
        Authorization memory auth =
            bookAuth(lenderKey, lender, address(book), rp(500_000), book.fundNonce(ID, APR, salt), salt);

        vm.startPrank(relayer);
        vm.expectRevert(MockIDRX.InvalidSignature.selector);
        book.fundWithAuthorization(ID2, lender, rp(500_000), APR, auth);
        vm.expectRevert(MockIDRX.InvalidSignature.selector);
        book.fundWithAuthorization(ID, lender, rp(600_000), APR, auth);
        book.fundWithAuthorization(ID, lender, rp(500_000), APR, auth);
        vm.expectRevert(MockIDRX.AuthorizationAlreadyUsed.selector);
        book.fundWithAuthorization(ID, lender, rp(500_000), APR, auth);
        vm.stopPrank();
    }

    function test_direct_aFundingSignatureForOneRateCannotBeReplayedWithAnother() public {
        openLoan(ID, ATT, rp(2_000_000));
        topUp(lender, rp(2_000_000));
        bytes32 salt = keccak256("s1");
        // The lender agreed to 7,5% only.
        Authorization memory auth =
            bookAuth(lenderKey, lender, address(book), rp(500_000), book.fundNonce(ID, 750, salt), salt);

        // A relayer that sends it with another rate fails the token's check on the signed nonce, so it
        // can neither set a rate for the first lender nor make a later lender join at another one.
        vm.startPrank(relayer);
        vm.expectRevert(MockIDRX.InvalidSignature.selector);
        book.fundWithAuthorization(ID, lender, rp(500_000), 900, auth);
        assertEq(book.loanOf(ID).aprBps, 0);

        book.fundWithAuthorization(ID, lender, rp(500_000), 750, auth);
        vm.stopPrank();
        assertEq(book.loanOf(ID).aprBps, 750);
        assertEq(book.shareOf(ID, lender), rp(500_000));
    }

    function test_direct_aLaterSignedFundingAtAnotherRateRevertsRateMismatch() public {
        openLoan(ID, ATT, rp(2_000_000));
        topUp(lender, rp(2_000_000));
        fundSigned(ID, rp(500_000), keccak256("s1"));

        bytes32 salt = keccak256("s2");
        Authorization memory auth =
            bookAuth(lenderKey, lender, address(book), rp(500_000), book.fundNonce(ID, 1000, salt), salt);
        vm.prank(relayer);
        vm.expectRevert(DirectLoanBook.RateMismatch.selector);
        book.fundWithAuthorization(ID, lender, rp(500_000), 1000, auth);
    }

    function test_direct_aFundingNonceBindsTheRate() public view {
        bytes32 salt = keccak256("s");
        assertTrue(book.fundNonce(ID, 750, salt) != book.fundNonce(ID, 900, salt));
        assertEq(
            book.fundNonce(ID, 750, salt),
            keccak256(abi.encode(book.FUND_INTENT(), address(book), ID, uint16(750), salt))
        );
    }

    function test_direct_repayWithAuthorization_paysFromTheBorrowersSaldo() public {
        openLoan(ID, ATT, rp(2_000_000));
        topUp(lender, rp(2_000_000));
        fundSigned(ID, rp(2_000_000), keccak256("s1"));

        bytes32 salt = keccak256("cicilan-1");
        uint256 amount = rp(500_000);
        Authorization memory auth = bookAuth(
            borrowerKey, borrower, address(book), amount, book.intentNonce(book.REPAY_INTENT(), ID, salt), salt
        );
        vm.prank(relayer);
        book.repayWithAuthorization(ID, borrower, amount, auth);
        assertEq(book.loanOf(ID).repaid, amount);
        assertEq(token.balanceOf(borrower), rp(1_500_000));

        // A repayment signature is not a funding one.
        openLoan(ID2, ATT2, rp(2_000_000));
        topUp(lender, amount);
        Authorization memory fake =
            bookAuth(lenderKey, lender, address(book), amount, book.intentNonce(book.REPAY_INTENT(), ID2, salt), salt);
        vm.prank(relayer);
        vm.expectRevert(MockIDRX.InvalidSignature.selector);
        book.fundWithAuthorization(ID2, lender, amount, APR, fake);
    }

    function test_direct_claimFor_andRefundFor_onlyEverPayTheLender() public {
        openLoan(ID, ATT, rp(2_000_000));
        topUp(lender, rp(2_000_000));
        fundSigned(ID, rp(2_000_000), keccak256("s1"));
        uint256 owed = rp(600_000);
        topUp(borrower, owed);
        vm.prank(borrower);
        token.approve(address(book), owed);
        vm.prank(borrower);
        book.repay(ID, owed);

        uint256 claimable = book.claimable(ID, lender);
        vm.prank(relayer);
        book.claimFor(ID, lender);
        assertEq(token.balanceOf(lender), claimable);
        assertEq(token.balanceOf(relayer), 0);

        openLoan(ID2, ATT2, rp(2_000_000));
        topUp(lender, rp(500_000));
        fundSigned(ID2, rp(500_000), keccak256("s2"));
        vm.prank(operator);
        book.cancel(ID2);
        uint256 before = token.balanceOf(lender);
        vm.prank(other);
        book.refundFor(ID2, lender);
        assertEq(token.balanceOf(lender), before + rp(500_000));
        assertEq(token.balanceOf(other), 0);
    }

    // ------------------------------------------------------------------ InvoiceBook

    function test_invoice_fundAndRepayWithAuthorization_andRefundForPaysTheHolder() public {
        uint256 due = invoices.ceilingDue(rp(20_000_000), 1_200, 60);
        vm.prank(operator);
        invoices.create(INV, borrower, rp(20_000_000), 1_200, 60, due, ATT3);

        topUp(lender, rp(5_000_000));
        bytes32 salt = keccak256("inv-s1");
        Authorization memory auth = bookAuth(
            lenderKey,
            lender,
            address(invoices),
            rp(5_000_000),
            invoices.intentNonce(invoices.FUND_INTENT(), INV, salt),
            salt
        );
        vm.prank(relayer);
        uint256 tokenId = invoices.fundWithAuthorization(INV, lender, rp(5_000_000), auth);
        assertEq(shares.ownerOf(tokenId), lender);
        assertEq(token.balanceOf(lender), 0);

        vm.prank(operator);
        invoices.cancel(INV);
        vm.prank(relayer);
        invoices.refundFor(tokenId);
        assertEq(token.balanceOf(lender), rp(5_000_000));
        assertEq(token.balanceOf(relayer), 0);
    }

    function test_invoice_repayWithAuthorization() public {
        uint256 due = invoices.ceilingDue(rp(20_000_000), 1_200, 60);
        vm.prank(operator);
        invoices.create(INV, borrower, rp(20_000_000), 1_200, 60, due, ATT3);
        topUp(lender, rp(20_000_000));
        bytes32 salt = keccak256("inv-s1");
        Authorization memory fundAuth = bookAuth(
            lenderKey,
            lender,
            address(invoices),
            rp(20_000_000),
            invoices.intentNonce(invoices.FUND_INTENT(), INV, salt),
            salt
        );
        vm.prank(relayer);
        invoices.fundWithAuthorization(INV, lender, rp(20_000_000), fundAuth);
        assertEq(token.balanceOf(borrower), rp(20_000_000));

        bytes32 rsalt = keccak256("inv-r1");
        Authorization memory repayAuth = bookAuth(
            borrowerKey,
            borrower,
            address(invoices),
            rp(1_000_000),
            invoices.intentNonce(invoices.REPAY_INTENT(), INV, rsalt),
            rsalt
        );
        vm.prank(relayer);
        invoices.repayWithAuthorization(INV, borrower, rp(1_000_000), repayAuth);
        assertEq(invoices.invoiceOf(INV).repaid, rp(1_000_000));
    }
}
