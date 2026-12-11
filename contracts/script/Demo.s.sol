// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Script, console} from "forge-std/Script.sol";
import {AttestationRegistry} from "../src/AttestationRegistry.sol";
import {KoperasiPool} from "../src/KoperasiPool.sol";
import {KoperasiPoolFactory} from "../src/KoperasiPoolFactory.sol";
import {MockIDRX} from "../src/MockIDRX.sol";
import {PoolGovernance} from "../src/PoolGovernance.sol";
import {AttestationInput} from "../src/interfaces/IAttestationRegistry.sol";
import {ApproveInput} from "../src/interfaces/IKoperasiPool.sol";
import {
    Action,
    Grade,
    LoanStatus,
    Limits,
    MintKind,
    PoolParams,
    Score,
    SignedApproval,
    Signers
} from "../src/types/LokarthaTypes.sol";

/// @title Demo
/// @notice Local demo on anvil: creates the synthetic koperasi "Koperasi Sejahtera", deposits Rp50.000.000 and
///         takes one Rp5.000.000, 8-month, grade B loan to `Active`.
/// @dev ANVIL ONLY: reverts unless `block.chainid == 31337`. Run {Deploy} first; this script reads
///      `deployments/31337.json`. The koperasi signers (officer, manager, supervisor) are anvil's well-known
///      development accounts 5, 6 and 7, derived from the public anvil mnemonic. Those keys are PUBLIC test
///      keys shared by everybody running anvil: never use them, or fund their addresses, on any real network.
///      Required env: DEPLOYER_PRIVATE_KEY, RELAYER_PRIVATE_KEY, ATTESTOR_PRIVATE_KEY, SCORER_PRIVATE_KEY,
///      BRIDGE_PRIVATE_KEY (the keys {Deploy} used).
contract Demo is Script {
    /// @dev The script was started on a chain other than anvil.
    error AnvilOnly();
    /// @dev The demo loan did not reach `Active`.
    /// @param status The status the loan ended in.
    error LoanNotActive(LoanStatus status);

    uint256 internal constant ANVIL_CHAIN_ID = 31337;
    /// @dev Mnemonic of anvil's default accounts. Public test material; never use outside a local anvil.
    string internal constant ANVIL_MNEMONIC = "test test test test test test test test test test test junk";
    /// @dev Anvil account indexes: 5, 6 and 7 are the officer, manager and supervisor; 8 and 9 are the synthetic
    ///      off-ramp and fee recipient.
    uint32 internal constant OFFICER_INDEX = 5;
    uint32 internal constant MANAGER_INDEX = 6;
    uint32 internal constant SUPERVISOR_INDEX = 7;
    uint32 internal constant OFF_RAMP_INDEX = 8;
    uint32 internal constant FEE_RECIPIENT_INDEX = 9;

    bytes32 internal constant KOPERASI_REF = keccak256("Koperasi Sejahtera");
    bytes32 internal constant LOAN_ID = keccak256("Koperasi Sejahtera/loan-1");
    bytes32 internal constant WITHDRAWAL_ACCOUNT_REF = keccak256("Koperasi Sejahtera/withdrawal-account");
    uint256 internal constant DEPOSIT = 50_000_000 * Limits.RUPIAH;
    uint256 internal constant PRINCIPAL = 5_000_000 * Limits.RUPIAH;
    uint8 internal constant TERM_MONTHS = 8;

    uint256 private _nonce;

    /// @notice Runs the demo against the local deployment and logs the resulting loan status.
    function run() external {
        if (block.chainid != ANVIL_CHAIN_ID) revert AnvilOnly();

        string memory json = vm.readFile(string.concat("./deployments/", vm.toString(block.chainid), ".json"));
        KoperasiPoolFactory factory = KoperasiPoolFactory(vm.parseJsonAddress(json, ".koperasiPoolFactory"));
        MockIDRX token = MockIDRX(vm.parseJsonAddress(json, ".mockIdrx"));
        AttestationRegistry attestations = AttestationRegistry(vm.parseJsonAddress(json, ".attestationRegistry"));

        (KoperasiPool pool, PoolGovernance governance) = _createKoperasi(factory);
        _deposit(token, pool);
        _runLoan(factory, attestations, pool, governance);

        console.log("pool", address(pool));
        console.log("governance", address(governance));
        LoanStatus status = pool.getLoan(LOAN_ID).status;
        if (status != LoanStatus.Active) revert LoanNotActive(status);
        console.log("loan Active");
    }

    function _createKoperasi(KoperasiPoolFactory factory) private returns (KoperasiPool, PoolGovernance) {
        Signers memory signers;
        signers.officers = new address[](1);
        signers.officers[0] = vm.addr(_key(OFFICER_INDEX));
        signers.managers = new address[](1);
        signers.managers[0] = vm.addr(_key(MANAGER_INDEX));
        signers.supervisors = new address[](1);
        signers.supervisors[0] = vm.addr(_key(SUPERVISOR_INDEX));
        PoolParams memory params = PoolParams({
            aprBps: [Limits.DEFAULT_APR_A_BPS, Limits.DEFAULT_APR_B_BPS, Limits.DEFAULT_APR_C_BPS],
            maxLoanBps: Limits.DEFAULT_MAX_LOAN_BPS,
            singleApprovalLimit: Limits.DEFAULT_SINGLE_APPROVAL_LIMIT,
            maxOverrideBps: Limits.DEFAULT_MAX_OVERRIDE_BPS,
            withdrawDelay: Limits.DEFAULT_WITHDRAW_DELAY,
            serviceFeeBps: Limits.DEFAULT_SERVICE_FEE_BPS
        });

        vm.startBroadcast(vm.envUint("DEPLOYER_PRIVATE_KEY"));
        (address pool, address governance) = factory.createPool(
            KOPERASI_REF,
            signers,
            params,
            vm.addr(_key(OFF_RAMP_INDEX)),
            vm.addr(_key(FEE_RECIPIENT_INDEX)),
            WITHDRAWAL_ACCOUNT_REF
        );
        vm.stopBroadcast();
        return (KoperasiPool(pool), PoolGovernance(governance));
    }

    function _deposit(MockIDRX token, KoperasiPool pool) private {
        vm.startBroadcast(vm.envUint("BRIDGE_PRIVATE_KEY"));
        token.mintToPool(address(pool), DEPOSIT, MintKind.Deposit, keccak256("Koperasi Sejahtera/deposit-1"), 0);
        vm.stopBroadcast();
    }

    function _runLoan(
        KoperasiPoolFactory factory,
        AttestationRegistry attestations,
        KoperasiPool pool,
        PoolGovernance governance
    ) private {
        bytes32 attestationId = keccak256("Koperasi Sejahtera/nullifier-1");
        Score memory score = Score({
            applicationRef: LOAN_ID,
            grade: Grade.B,
            recommendedLimit: PRINCIPAL,
            recommendedMonths: TERM_MONTHS,
            featureCommitment: keccak256("demo-features"),
            attestationsHash: keccak256(abi.encodePacked(attestationId)),
            rulesVersion: keccak256("rules-v1"),
            nonce: ++_nonce,
            deadline: block.timestamp + 1 hours
        });
        ApproveInput memory input = ApproveInput({
            principal: PRINCIPAL, termMonths: TERM_MONTHS, decisionCommitment: keccak256("demo-decision")
        });
        bytes32 paramsHash = keccak256(
            abi.encode(input.principal, input.termMonths, input.decisionCommitment, factory.scoreDigest(score))
        );
        bytes memory scoreSig = _sign(vm.envUint("SCORER_PRIVATE_KEY"), factory.scoreDigest(score));
        SignedApproval memory reviewApproval =
            _approval(governance, _key(OFFICER_INDEX), Action.StartReview, LOAN_ID, 0);
        SignedApproval[] memory approvals = new SignedApproval[](1);
        approvals[0] = _approval(governance, _key(OFFICER_INDEX), Action.Approve, LOAN_ID, paramsHash);
        bytes32[] memory ids = new bytes32[](1);
        ids[0] = attestationId;
        AttestationInput memory attestation = AttestationInput({
            applicationRef: LOAN_ID,
            commitment: keccak256("demo-commitment"),
            periodEnd: uint64(block.timestamp - 1 days),
            nullifier: attestationId,
            verifierKind: 0,
            deadline: block.timestamp + 1 hours
        });
        bytes memory attestationSig = _sign(vm.envUint("ATTESTOR_PRIVATE_KEY"), attestations.digest(attestation));

        vm.startBroadcast(vm.envUint("RELAYER_PRIVATE_KEY"));
        pool.submit(LOAN_ID, keccak256("demo-application"), keccak256("demo-consent"));
        pool.startReview(LOAN_ID, reviewApproval);
        attestations.record(attestation, attestationSig);
        pool.approve(LOAN_ID, input, score, scoreSig, ids, approvals);
        pool.confirmTerms(LOAN_ID, keccak256("demo-terms"));
        pool.disburse(LOAN_ID, keccak256("Koperasi Sejahtera/payout-1"));
        vm.stopBroadcast();
    }

    function _approval(PoolGovernance governance, uint256 pk, Action action, bytes32 subject, bytes32 paramsHash)
        private
        returns (SignedApproval memory)
    {
        uint256 nonce = ++_nonce;
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory signature = _sign(pk, governance.approvalDigest(action, subject, paramsHash, nonce, deadline));
        return SignedApproval({signer: vm.addr(pk), nonce: nonce, deadline: deadline, signature: signature});
    }

    function _key(uint32 index) private pure returns (uint256) {
        return vm.deriveKey(ANVIL_MNEMONIC, index);
    }

    function _sign(uint256 pk, bytes32 digest) private pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }
}
