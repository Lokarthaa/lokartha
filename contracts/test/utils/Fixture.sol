// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {Action, Limits, PoolParams, SignedApproval} from "../../src/types/LokarthaTypes.sol";

/// @dev Shared keys, default parameters and approval signing for the M1 contract tests.
abstract contract Fixture is Test {
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant APPROVAL_TYPEHASH = keccak256(
        "Approval(address pool,uint8 action,bytes32 subject,bytes32 paramsHash,uint256 nonce,uint256 deadline)"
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

    constructor() {
        (officer, officerPk) = makeAddrAndKey("officer");
        (officer2, officer2Pk) = makeAddrAndKey("officer2");
        (manager, managerPk) = makeAddrAndKey("manager");
        (supervisor, supervisorPk) = makeAddrAndKey("supervisor");
        (stranger, strangerPk) = makeAddrAndKey("stranger");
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
