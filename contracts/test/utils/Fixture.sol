// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {AttestationRegistry} from "../../src/AttestationRegistry.sol";
import {KoperasiPool} from "../../src/KoperasiPool.sol";
import {KoperasiPoolFactory} from "../../src/KoperasiPoolFactory.sol";
import {MockIDRX} from "../../src/MockIDRX.sol";
import {PoolGovernance} from "../../src/PoolGovernance.sol";
import {AttestationInput, IAttestationRegistry} from "../../src/interfaces/IAttestationRegistry.sol";
import {ApproveInput} from "../../src/interfaces/IKoperasiPool.sol";
import {
    Action,
    ChangeKind,
    Grade,
    InitialRoles,
    Limits,
    MintKind,
    PoolParams,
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
        "Score(bytes32 applicationRef,uint8 grade,uint256 recommendedLimit,uint8 recommendedMonths,bytes32 featureCommitment,bytes32 attestationsHash,bytes32 rulesVersion,uint256 nonce,uint256 deadline)"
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
    address internal roleAdminAddr = makeAddr("roleAdmin");
    address internal adminAddr = makeAddr("admin");
    address internal operatorAddr = makeAddr("operator");
    address internal bridgeAddr = makeAddr("bridge");
    address internal pauserAddr = makeAddr("pauser");
    address internal attestorAddr;
    uint256 internal attestorPk;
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
        (attestorAddr, attestorPk) = makeAddrAndKey("attestor");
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
            roleAdminAddr,
            adminAddr,
            InitialRoles({operator: operatorAddr, bridge: bridgeAddr, pauser: pauserAddr}),
            address(poolImpl),
            address(governanceImpl),
            token,
            IAttestationRegistry(address(attestations)),
            scorerAddr
        );
        token.setRegistry(factory);

        vm.prank(adminAddr);
        (address poolAddr, address governanceAddr) = factory.createPool(
            KOPERASI_REF, defaultSigners(), defaultParams(), offRampAddr, feeRecipientAddr, WITHDRAWAL_ACCOUNT_REF
        );
        koperasiPool = KoperasiPool(poolAddr);
        poolGovernance = PoolGovernance(governanceAddr);
    }

    /// @dev Mints `amount` into the fixture pool as a deposit through the bridge.
    function deposit(uint256 amount, bytes32 ref) internal {
        vm.prank(bridgeAddr);
        token.mintToPool(address(koperasiPool), amount, MintKind.Deposit, ref, 0);
    }

    /// @dev Mints `amount` into the fixture pool as a repayment of `loanId` through the bridge.
    function repay(bytes32 loanId, uint256 amount, bytes32 ref) internal {
        repayTo(address(koperasiPool), loanId, amount, ref);
    }

    /// @dev Mints `amount` into `pool` as a repayment of `loanId` through the bridge.
    function repayTo(address pool, bytes32 loanId, uint256 amount, bytes32 ref) internal {
        vm.prank(bridgeAddr);
        token.mintToPool(pool, amount, MintKind.Repayment, ref, loanId);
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
                s.recommendedMonths,
                s.featureCommitment,
                s.attestationsHash,
                s.rulesVersion,
                s.nonce,
                s.deadline
            )
        );
        return _sign(pk, keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
    }

    /// @dev Next unused value for approval and score nonces; one counter serves every signer.
    uint256 private _nextNonce = 1;

    /// @dev Returns a fresh nonce.
    function freshNonce() internal returns (uint256) {
        return _nextNonce++;
    }

    /// @dev Records a dev attestation for `applicationRef` with `nullifier`, signed by the attestor.
    function recordAttestation(bytes32 applicationRef, bytes32 nullifier) internal returns (bytes32 id) {
        AttestationInput memory a = AttestationInput({
            applicationRef: applicationRef,
            commitment: keccak256(abi.encode("commitment", nullifier)),
            periodEnd: uint64(vm.getBlockTimestamp() - 1 days),
            nullifier: nullifier,
            verifierKind: 0,
            deadline: vm.getBlockTimestamp() + 1 hours
        });
        id = attestations.record(a, _sign(attestorPk, attestations.digest(a)));
    }

    /// @dev Takes a loan through submit, review, approval and terms confirmation, leaving it `Approved`.
    ///      Adds the Manager approval when `principal` exceeds the single-approval limit.
    function originate(bytes32 loanId, Grade grade, uint256 recommendedLimit, uint256 principal, uint8 termMonths)
        internal
    {
        vm.startPrank(operatorAddr);
        koperasiPool.submit(loanId, keccak256("application"), keccak256("consent"));
        koperasiPool.startReview(loanId, _poolApproval(officerPk, Action.StartReview, loanId, bytes32(0)));
        vm.stopPrank();

        bytes32[] memory ids = new bytes32[](1);
        ids[0] = recordAttestation(loanId, keccak256(abi.encode("nullifier", loanId)));
        Score memory score = Score({
            applicationRef: loanId,
            grade: grade,
            recommendedLimit: recommendedLimit,
            recommendedMonths: termMonths,
            featureCommitment: keccak256("features"),
            attestationsHash: keccak256(abi.encodePacked(ids)),
            rulesVersion: keccak256("rules-v1"),
            nonce: freshNonce(),
            deadline: vm.getBlockTimestamp() + 1 hours
        });
        ApproveInput memory input =
            ApproveInput({principal: principal, termMonths: termMonths, decisionCommitment: keccak256("decision")});
        SignedApproval[] memory approvals = _approveApprovals(loanId, input, factory.scoreDigest(score));

        vm.startPrank(operatorAddr);
        koperasiPool.approve(loanId, input, score, signScore(scorerPk, address(factory), score), ids, approvals);
        koperasiPool.confirmTerms(loanId, keccak256("terms"));
        vm.stopPrank();
    }

    /// @dev Officer approval of `Approve`, plus a Manager approval above the single-approval limit.
    function _approveApprovals(bytes32 loanId, ApproveInput memory input, bytes32 scoreDigest)
        private
        returns (SignedApproval[] memory approvals)
    {
        bytes32 paramsHash =
            keccak256(abi.encode(input.principal, input.termMonths, input.decisionCommitment, scoreDigest));
        bool needsManager = input.principal > defaultParams().singleApprovalLimit;
        approvals = new SignedApproval[](needsManager ? 2 : 1);
        approvals[0] = _poolApproval(officerPk, Action.Approve, loanId, paramsHash);
        if (needsManager) approvals[1] = _poolApproval(managerPk, Action.Approve, loanId, paramsHash);
    }

    function _poolApproval(uint256 pk, Action a, bytes32 subject, bytes32 paramsHash)
        private
        returns (SignedApproval memory)
    {
        return signApproval(pk, address(poolGovernance), address(koperasiPool), a, subject, paramsHash, freshNonce());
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

    // -- shared pool helpers ----------------------------------------------------------------

    /// @dev Creates another pool through the factory with `params`, the fixture signers, off-ramp, fee recipient
    ///      and withdrawal account. Does not select it; see {usePool}.
    function createPool(bytes32 koperasiRef, PoolParams memory params)
        internal
        returns (KoperasiPool pool, PoolGovernance governance)
    {
        vm.prank(adminAddr);
        (address poolAddr, address governanceAddr) = factory.createPool(
            koperasiRef, defaultSigners(), params, offRampAddr, feeRecipientAddr, WITHDRAWAL_ACCOUNT_REF
        );
        return (KoperasiPool(poolAddr), PoolGovernance(governanceAddr));
    }

    /// @dev Points the fixture helpers ({deposit}, {repay}, {originate}, {signPool}...) at `pool`.
    function usePool(KoperasiPool pool, PoolGovernance governance) internal {
        koperasiPool = pool;
        poolGovernance = governance;
    }

    /// @dev Signs `a` for the fixture pool with a fresh nonce.
    function signPool(uint256 pk, Action a, bytes32 subject, bytes32 paramsHash)
        internal
        returns (SignedApproval memory)
    {
        return signApproval(pk, address(poolGovernance), address(koperasiPool), a, subject, paramsHash, freshNonce());
    }

    /// @dev Manager and Supervisor approvals of `Withdraw` for the withdrawal account currently registered.
    function withdrawApprovals(uint256 amount, bytes32 payoutRef) internal returns (SignedApproval[] memory approvals) {
        bytes32 paramsHash = keccak256(abi.encode(amount, poolGovernance.withdrawalAccountRef()));
        approvals = new SignedApproval[](2);
        approvals[0] = signPool(managerPk, Action.Withdraw, payoutRef, paramsHash);
        approvals[1] = signPool(supervisorPk, Action.Withdraw, payoutRef, paramsHash);
    }

    /// @dev Requests a withdrawal as the operator, with Manager and Supervisor approvals.
    function requestPoolWithdrawal(uint256 amount, bytes32 payoutRef) internal returns (bytes32) {
        SignedApproval[] memory approvals = withdrawApprovals(amount, payoutRef);
        vm.prank(operatorAddr);
        return koperasiPool.requestWithdrawal(amount, payoutRef, approvals);
    }

    /// @dev Cancels a pending withdrawal with an approval of `signerPk`.
    function cancelPoolWithdrawal(bytes32 requestId, uint256 signerPk) internal {
        SignedApproval memory a = signPool(signerPk, Action.CancelWithdrawal, requestId, bytes32(0));
        vm.prank(operatorAddr);
        koperasiPool.cancelWithdrawal(requestId, a);
    }

    /// @dev Proposes a governance change as the operator, with Manager and Supervisor approvals.
    function proposePoolChange(ChangeKind kind, bytes memory payload) internal returns (bytes32 changeId) {
        bytes32 subject = keccak256(abi.encode(kind, keccak256(payload)));
        SignedApproval[] memory approvals = new SignedApproval[](2);
        approvals[0] = signPool(managerPk, Action.ProposeChange, subject, bytes32(0));
        approvals[1] = signPool(supervisorPk, Action.ProposeChange, subject, bytes32(0));
        vm.prank(operatorAddr);
        changeId = poolGovernance.proposeChange(kind, payload, approvals);
    }

    /// @dev Proposes a governance change, waits out the delay and executes it.
    function governPool(ChangeKind kind, bytes memory payload) internal {
        bytes32 changeId = proposePoolChange(kind, payload);
        vm.warp(vm.getBlockTimestamp() + Limits.CHANGE_DELAY);
        vm.prank(operatorAddr);
        poolGovernance.executeChange(changeId);
    }

    /// @dev Invariant 1: the pool's token balance equals idle cash plus pending withdrawals.
    function assertEscrowInvariant() internal view {
        assertEq(token.balanceOf(address(koperasiPool)), koperasiPool.idleCash() + koperasiPool.pendingWithdrawals());
    }
}
