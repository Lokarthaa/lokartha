// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {AttestationRegistry} from "../src/AttestationRegistry.sol";
import {IAttestationRegistry, AttestationInput} from "../src/interfaces/IAttestationRegistry.sol";
import {Limits} from "../src/types/LokarthaTypes.sol";

contract AttestationRegistryTest is Test {
    AttestationRegistry internal registry;

    address internal admin = makeAddr("admin");
    address internal attestor;
    uint256 internal attestorKey;
    address internal anyone = makeAddr("anyone");

    bytes32 internal constant APP = keccak256("app-1");

    function setUp() public {
        vm.warp(1_800_000_000);
        (attestor, attestorKey) = makeAddrAndKey("attestor");
        registry = new AttestationRegistry(admin, attestor);
    }

    // -- helpers -------------------------------------------------------------

    function _input() internal view returns (AttestationInput memory) {
        return AttestationInput({
            applicationRef: APP,
            commitment: keccak256("commitment"),
            periodEnd: uint64(vm.getBlockTimestamp() - 1 days),
            nullifier: keccak256("nullifier-1"),
            verifierKind: 1,
            deadline: vm.getBlockTimestamp() + 1 hours
        });
    }

    function _sign(uint256 key, AttestationInput memory a) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, registry.digest(a));
        return abi.encodePacked(r, s, v);
    }

    function _record(AttestationInput memory a) internal returns (bytes32) {
        bytes memory sig = _sign(attestorKey, a);
        vm.prank(anyone);
        return registry.record(a, sig);
    }

    // -- constructor / metadata ---------------------------------------------

    function test_constructor_grantsRoles() public view {
        assertTrue(registry.hasRole(registry.DEFAULT_ADMIN_ROLE(), admin));
        assertTrue(registry.hasRole(registry.ATTESTOR_ROLE(), attestor));
        assertEq(registry.ATTESTOR_ROLE(), keccak256("LOKARTHA_ATTESTOR"));
    }

    function test_constructor_revertsOnZeroAddress() public {
        vm.expectRevert(AttestationRegistry.ZeroAddress.selector);
        new AttestationRegistry(address(0), attestor);
        vm.expectRevert(AttestationRegistry.ZeroAddress.selector);
        new AttestationRegistry(admin, address(0));
    }

    function test_digest_matchesTypedData() public view {
        AttestationInput memory a = _input();
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256(
                    "Attestation(bytes32 applicationRef,bytes32 commitment,uint64 periodEnd,bytes32 nullifier,uint8 verifierKind,uint256 deadline)"
                ),
                a.applicationRef,
                a.commitment,
                a.periodEnd,
                a.nullifier,
                a.verifierKind,
                a.deadline
            )
        );
        bytes32 domainSeparator = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Lokartha Attestation Registry"),
                keccak256("1"),
                block.chainid,
                address(registry)
            )
        );
        assertEq(registry.digest(a), keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash)));
    }

    // -- record: happy path -------------------------------------------------

    function test_record_storesAndEmits() public {
        AttestationInput memory a = _input();
        bytes memory sig = _sign(attestorKey, a);

        vm.expectEmit(true, true, false, true, address(registry));
        emit IAttestationRegistry.AttestationRecorded(
            a.nullifier, a.applicationRef, a.commitment, a.periodEnd, a.verifierKind
        );
        vm.prank(anyone);
        bytes32 id = registry.record(a, sig);

        assertEq(id, a.nullifier);
        (bytes32 appRef, bytes32 commitment, uint64 periodEnd, uint8 kind, uint64 recordedAt) =
            registry.getAttestation(id);
        assertEq(appRef, a.applicationRef);
        assertEq(commitment, a.commitment);
        assertEq(periodEnd, a.periodEnd);
        assertEq(kind, a.verifierKind);
        assertEq(recordedAt, uint64(block.timestamp));
    }

    function test_periodAgeLimitsArePinned() public pure {
        // The API mirrors this bound (less a day); changing it is a decision for both sides.
        assertEq(Limits.MAX_PERIOD_AGE, 45 days);
        assertEq(Limits.ATTESTATION_TTL, 30 days);
    }

    function test_record_allowsPeriodEndEqualToNow() public {
        AttestationInput memory a = _input();
        a.periodEnd = uint64(block.timestamp);
        _record(a);
        assertTrue(registry.isValidFor(a.nullifier, APP));
    }

    function test_record_allowsPeriodEndExactlyMaxAge() public {
        AttestationInput memory a = _input();
        a.periodEnd = uint64(block.timestamp - Limits.MAX_PERIOD_AGE);
        _record(a);
        assertTrue(registry.isValidFor(a.nullifier, APP));
    }

    function test_record_allowsDevVerifierKind() public {
        AttestationInput memory a = _input();
        a.verifierKind = 0;
        _record(a);
        assertTrue(registry.isValidFor(a.nullifier, APP));
    }

    function test_record_allowsDeadlineEqualToNow() public {
        AttestationInput memory a = _input();
        a.deadline = block.timestamp;
        _record(a);
        assertTrue(registry.isValidFor(a.nullifier, APP));
    }

    // -- record: reverts ----------------------------------------------------

    function test_record_revertsWhenSignerIsNotAttestor() public {
        (, uint256 otherKey) = makeAddrAndKey("not-attestor");
        AttestationInput memory a = _input();
        bytes memory sig = _sign(otherKey, a);
        vm.expectRevert(AttestationRegistry.InvalidSigner.selector);
        registry.record(a, sig);
    }

    function test_record_revertsWhenSignatureCoversDifferentPayload() public {
        AttestationInput memory a = _input();
        bytes memory sig = _sign(attestorKey, a);
        a.commitment = keccak256("tampered");
        vm.expectRevert(AttestationRegistry.InvalidSigner.selector);
        registry.record(a, sig);
    }

    function test_record_revertsWhenDeadlinePassed() public {
        AttestationInput memory a = _input();
        a.deadline = block.timestamp - 1;
        bytes memory sig = _sign(attestorKey, a);
        vm.expectRevert(AttestationRegistry.DeadlineExpired.selector);
        registry.record(a, sig);
    }

    function test_record_revertsOnNullifierReuse() public {
        AttestationInput memory a = _input();
        _record(a);
        bytes memory sig = _sign(attestorKey, a);
        vm.expectRevert(AttestationRegistry.NullifierUsed.selector);
        registry.record(a, sig);
    }

    function test_record_revertsWhenPeriodEndInFuture() public {
        AttestationInput memory a = _input();
        a.periodEnd = uint64(block.timestamp + 1);
        bytes memory sig = _sign(attestorKey, a);
        vm.expectRevert(AttestationRegistry.PeriodEndInFuture.selector);
        registry.record(a, sig);
    }

    function test_record_revertsWhenPeriodTooOld() public {
        AttestationInput memory a = _input();
        a.periodEnd = uint64(block.timestamp - Limits.MAX_PERIOD_AGE - 1);
        bytes memory sig = _sign(attestorKey, a);
        vm.expectRevert(AttestationRegistry.PeriodTooOld.selector);
        registry.record(a, sig);
    }

    function test_record_revertsOnInvalidVerifierKind() public {
        AttestationInput memory a = _input();
        a.verifierKind = 2;
        bytes memory sig = _sign(attestorKey, a);
        vm.expectRevert(AttestationRegistry.InvalidVerifierKind.selector);
        registry.record(a, sig);
    }

    function test_record_revertsOnZeroApplicationRef() public {
        AttestationInput memory a = _input();
        a.applicationRef = bytes32(0);
        bytes memory sig = _sign(attestorKey, a);
        vm.expectRevert(AttestationRegistry.ZeroApplicationRef.selector);
        registry.record(a, sig);
    }

    function test_record_revertsOnMalformedSignature() public {
        AttestationInput memory a = _input();
        vm.expectRevert(AttestationRegistry.InvalidSigner.selector);
        registry.record(a, hex"1234");
    }

    function test_record_revokedAttestorCannotSign() public {
        bytes32 role = registry.ATTESTOR_ROLE();
        vm.prank(admin);
        registry.revokeRole(role, attestor);

        AttestationInput memory a = _input();
        bytes memory sig = _sign(attestorKey, a);
        vm.expectRevert(AttestationRegistry.InvalidSigner.selector);
        registry.record(a, sig);
    }

    // -- isValidFor ---------------------------------------------------------

    function test_isValidFor_trueForMatchingRefBeforeTtl() public {
        AttestationInput memory a = _input();
        _record(a);
        assertTrue(registry.isValidFor(a.nullifier, APP));
        vm.warp(vm.getBlockTimestamp() + Limits.ATTESTATION_TTL - 1);
        assertTrue(registry.isValidFor(a.nullifier, APP));
    }

    function test_isValidFor_falseAtAndAfterTtl() public {
        AttestationInput memory a = _input();
        _record(a);
        vm.warp(vm.getBlockTimestamp() + Limits.ATTESTATION_TTL);
        assertFalse(registry.isValidFor(a.nullifier, APP));
        vm.warp(vm.getBlockTimestamp() + 1 days);
        assertFalse(registry.isValidFor(a.nullifier, APP));
    }

    function test_isValidFor_falseForOtherRef() public {
        AttestationInput memory a = _input();
        _record(a);
        assertFalse(registry.isValidFor(a.nullifier, keccak256("other-app")));
    }

    function test_isValidFor_falseForUnknownId() public view {
        assertFalse(registry.isValidFor(keccak256("unknown"), APP));
    }

    function test_isValidFor_falseForZeroRefOnUnknownId() public view {
        assertFalse(registry.isValidFor(bytes32(0), bytes32(0)));
    }

    // -- admin --------------------------------------------------------------

    function test_attestorRoleManagedByAdminOnly() public {
        bytes32 role = registry.ATTESTOR_ROLE();
        bytes32 adminRole = registry.DEFAULT_ADMIN_ROLE();
        vm.prank(anyone);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, anyone, adminRole)
        );
        registry.grantRole(role, anyone);
    }

    // -- fuzz ---------------------------------------------------------------

    function testFuzz_record_periodWindow(uint64 age) public {
        age = uint64(bound(age, 0, 365 days));
        AttestationInput memory a = _input();
        a.periodEnd = uint64(block.timestamp - age);
        bytes memory sig = _sign(attestorKey, a);
        if (age > Limits.MAX_PERIOD_AGE) vm.expectRevert(AttestationRegistry.PeriodTooOld.selector);
        registry.record(a, sig);
    }
}
