// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {AttestationRegistry} from "../../src/AttestationRegistry.sol";
import {KoperasiPool} from "../../src/KoperasiPool.sol";
import {KoperasiPoolFactory} from "../../src/KoperasiPoolFactory.sol";
import {MockIDRX} from "../../src/MockIDRX.sol";
import {PoolGovernance} from "../../src/PoolGovernance.sol";
import {IAttestationRegistry} from "../../src/interfaces/IAttestationRegistry.sol";
import {
    Action,
    Limits,
    MintKind,
    PoolParams,
    Roles,
    Score,
    SignedApproval,
    Signers
} from "../../src/types/LokarthaTypes.sol";

/// @dev Shared keys, default parameters and approval signing for the M1 contract tests.
abstract contract Fixture is Test {
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant APPROVAL_TYPEHASH = keccak256(
        "Approval(address pool,uint8 action,bytes32 subject,bytes32 paramsHash,uint256 nonce,uint256 deadline)"
    );

    bytes32 private constant SCORE_TYPEHASH = keccak256(
        "Score(bytes32 applicationRef,uint8 grade,uint256 recommendedLimit,uint8 recommendedWeeks,bytes32 featureCommitment,bytes32 attestationsHash,bytes32 rulesVersion,uint256 nonce,uint256 deadline)"
    );

    address internal officer;
    uint256 internal officerPk;
    address internal officer2;
    uint256 internal officer2Pk;
    address internal manager;
    uint256 internal managerPk;
    address internal supervisor;
    uint256 internal supervisorPk;
    address internal stranger;
    uint256 internal strangerPk;

    /// @dev Reference of the koperasi created by {deployAll}.
    bytes32 internal constant KOPERASI_REF = keccak256("koperasi-1");
    /// @dev Reference of the withdrawal account created by {deployAll}.
    bytes32 internal constant WITHDRAWAL_ACCOUNT_REF = keccak256("withdrawal-account-1");

    // Role holders, set by {deployAll}.
    address internal adminAddr = makeAddr("admin");
    address internal operatorAddr = makeAddr("operator");
    address internal bridgeAddr = makeAddr("bridge");
    address internal pauserAddr = makeAddr("pauser");
    address internal attestorAddr = makeAddr("attestor");
    address internal scorerAddr;
    uint256 internal scorerPk;
    address internal offRampAddr = makeAddr("offRamp");
    address internal feeRecipientAddr = makeAddr("feeRecipient");

    // Contracts, set by {deployAll}.
    AttestationRegistry internal attestations;
    MockIDRX internal token;
    KoperasiPool internal poolImpl;
    PoolGovernance internal governanceImpl;
    KoperasiPoolFactory internal factory;
    KoperasiPool internal koperasiPool;
    PoolGovernance internal poolGovernance;

    constructor() {
        (scorerAddr, scorerPk) = makeAddrAndKey("scorer");
        (officer, officerPk) = makeAddrAndKey("officer");
        (officer2, officer2Pk) = makeAddrAndKey("officer2");
        (manager, managerPk) = makeAddrAndKey("manager");
        (supervisor, supervisorPk) = makeAddrAndKey("supervisor");
        (stranger, strangerPk) = makeAddrAndKey("stranger");
    }

    /// @dev Deploys the whole system, grants the operational roles and creates one pool with the
    ///      default parameters and the fixture signers. This contract is the MockIDRX deployer.
    function deployAll() internal {
        attestations = new AttestationRegistry(adminAddr, attestorAddr);
        token = new MockIDRX(address(this));
        poolImpl = new KoperasiPool();
        governanceImpl = new PoolGovernance();
        factory = new KoperasiPoolFactory(
            adminAddr,
            address(poolImpl),
            address(governanceImpl),
            token,
            IAttestationRegistry(address(attestations)),
            scorerAddr
        );
        token.setRegistry(factory);

        vm.startPrank(adminAddr);
        factory.grantRole(Roles.OPERATOR, operatorAddr);
        factory.grantRole(Roles.BRIDGE, bridgeAddr);
        factory.grantRole(Roles.PAUSER, pauserAddr);
        (address poolAddr, address governanceAddr) = factory.createPool(
            KOPERASI_REF, defaultSigners(), defaultParams(), offRampAddr, feeRecipientAddr, WITHDRAWAL_ACCOUNT_REF
        );
        vm.stopPrank();
        koperasiPool = KoperasiPool(poolAddr);
        poolGovernance = PoolGovernance(governanceAddr);
    }

    /// @dev Mints `amount` into the fixture pool as a deposit through the bridge.
    function deposit(uint256 amount, bytes32 ref) internal {
        vm.prank(bridgeAddr);
        token.mintToPool(address(koperasiPool), amount, MintKind.Deposit, ref, 0);
    }

    /// @dev One officer, one manager and one supervisor.
    function defaultSigners() internal view returns (Signers memory s) {
        s.officers = new address[](1);
        s.officers[0] = officer;
        s.managers = new address[](1);
        s.managers[0] = manager;
        s.supervisors = new address[](1);
        s.supervisors[0] = supervisor;
    }

    function defaultParams() internal pure returns (PoolParams memory) {
        return PoolParams({
            aprBps: [Limits.DEFAULT_APR_A_BPS, Limits.DEFAULT_APR_B_BPS, Limits.DEFAULT_APR_C_BPS],
            maxLoanBps: Limits.DEFAULT_MAX_LOAN_BPS,
            singleApprovalLimit: Limits.DEFAULT_SINGLE_APPROVAL_LIMIT,
            maxOverrideBps: Limits.DEFAULT_MAX_OVERRIDE_BPS,
            withdrawDelay: Limits.DEFAULT_WITHDRAW_DELAY,
            serviceFeeBps: Limits.DEFAULT_SERVICE_FEE_BPS
        });
    }

    /// @dev Signs an approval for `governance` with a deadline of one day from now.
    function signApproval(
        uint256 pk,
        address governance,
        address pool,
        Action a,
        bytes32 subject,
        bytes32 paramsHash,
        uint256 nonce
    ) internal view returns (SignedApproval memory) {
        uint256 deadline = vm.getBlockTimestamp() + 1 days;
        bytes memory signature = _sign(pk, _approvalDigest(governance, pool, a, subject, paramsHash, nonce, deadline));
        return SignedApproval({signer: vm.addr(pk), nonce: nonce, deadline: deadline, signature: signature});
    }

    /// @dev Signs `s` with the factory's EIP-712 score domain; `pk` is normally `scorerPk`.
    function signScore(uint256 pk, address factoryAddr, Score memory s) internal view returns (bytes memory) {
        bytes32 domain = keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256("Lokartha Pool Factory"), keccak256("1"), block.chainid, factoryAddr)
        );
        bytes32 structHash = keccak256(
            abi.encode(
                SCORE_TYPEHASH,
                s.applicationRef,
                uint8(s.grade),
                s.recommendedLimit,
                s.recommendedWeeks,
                s.featureCommitment,
                s.attestationsHash,
                s.rulesVersion,
                s.nonce,
                s.deadline
            )
        );
        return _sign(pk, keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
    }

    function _sign(uint256 pk, bytes32 digest) private pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _approvalDigest(
        address governance,
        address pool,
        Action a,
        bytes32 subject,
        bytes32 paramsHash,
        uint256 nonce,
        uint256 deadline
    ) private view returns (bytes32) {
        bytes32 domain = keccak256(
            abi.encode(
                DOMAIN_TYPEHASH, keccak256("Lokartha Pool Governance"), keccak256("1"), block.chainid, governance
            )
        );
        bytes32 structHash =
            keccak256(abi.encode(APPROVAL_TYPEHASH, pool, uint8(a), subject, paramsHash, nonce, deadline));
        return keccak256(abi.encodePacked("\x19\x01", domain, structHash));
    }
}
