// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {IPoolGovernance} from "./interfaces/IPoolGovernance.sol";
import {IRoleRegistry} from "./interfaces/IRoleRegistry.sol";
import {Action, Limits, PoolParams, SignedApproval, SignerRole, Signers} from "./types/LokarthaTypes.sol";

/// @title PoolGovernance
/// @notice Per-pool signer registry, parameter store and EIP-712 approval verifier. The koperasi's
///         officers, managers and supervisors never send transactions: the pool hands their signed
///         approvals to this contract and acts on the result.
/// @dev Deployed once as an implementation and cloned (EIP-1167) per pool. The EIP-712 domain uses
///      `address(this)`, so each clone has its own domain.
contract PoolGovernance is IPoolGovernance, Initializable, EIP712 {
    /// @dev EIP-712 typehash of an approval.
    bytes32 private constant APPROVAL_TYPEHASH = keccak256(
        "Approval(address pool,uint8 action,bytes32 subject,bytes32 paramsHash,uint256 nonce,uint256 deadline)"
    );

    address private _pool;
    IRoleRegistry private _factory;
    address private _offRamp;
    bytes32 private _withdrawalAccountRef;
    PoolParams private _params;

    mapping(address account => SignerRole role) private _roles;
    mapping(SignerRole role => address[] accounts) private _signersByRole;
    mapping(address signer => mapping(uint256 nonce => bool used)) private _nonceUsed;

    /// @notice A signer was registered with a role.
    /// @param account The signer.
    /// @param role The role granted.
    event SignerRegistered(address indexed account, SignerRole indexed role);
    /// @notice Pool parameters were set.
    /// @param params The new parameters.
    event ParamsSet(PoolParams params);
    /// @notice The withdrawal account reference was set.
    /// @param withdrawalAccountRef The new reference.
    event WithdrawalAccountSet(bytes32 withdrawalAccountRef);
    /// @notice The off-ramp address was set.
    /// @param offRamp The new off-ramp.
    event OffRampSet(address indexed offRamp);
    /// @notice An approval was verified and its nonce consumed.
    /// @param signer The approving signer.
    /// @param action The approved action.
    /// @param subject The action subject.
    /// @param nonce The consumed nonce.
    event ApprovalUsed(address indexed signer, Action indexed action, bytes32 indexed subject, uint256 nonce);

    /// @notice An address argument is zero.
    error ZeroAddress();
    /// @notice The caller is not the pool.
    error NotPool();
    /// @notice A role has no signers, or more than {Limits.MAX_SIGNERS_PER_ROLE}.
    error InvalidSignerCount();
    /// @notice An address was registered twice, within or across roles.
    error SignerAlreadyRegistered(address account);
    /// @notice A parameter is outside its {Limits} bound.
    error InvalidParams();
    /// @notice No approvals were supplied; verifying nothing must never succeed.
    error NoApprovals();
    /// @notice `approvals` and `required` differ in length.
    error ApprovalCountMismatch();
    /// @notice The approval signer is not registered.
    error SignerNotRegistered(address signer);
    /// @notice The approval signer does not hold the required role.
    error WrongSignerRole(address signer);
    /// @notice The same signer appears twice in one approval list.
    error DuplicateSigner(address signer);
    /// @notice The approval deadline has passed.
    error DeadlineExpired();
    /// @notice The approval nonce was already used.
    error NonceAlreadyUsed(address signer, uint256 nonce);
    /// @notice The signature is invalid for the signer.
    error InvalidSignature(address signer);

    modifier onlyPool() {
        if (msg.sender != _pool) revert NotPool();
        _;
    }

    /// @dev Locks the implementation; clones are set up through {initialize}.
    constructor() EIP712("Lokartha Pool Governance", "1") {
        _disableInitializers();
    }

    /// @notice Set up a cloned governance.
    /// @param pool The pool allowed to call {verifyApprovals}.
    /// @param factory Role registry (the factory) consulted for OPERATOR and ADMIN checks.
    /// @param signers Initial signers; each role needs 1 to {Limits.MAX_SIGNERS_PER_ROLE} distinct
    ///        addresses, and an address holds one role only.
    /// @param params Initial pool parameters, validated against {Limits}.
    /// @param offRamp_ Off-ramp address, nonzero.
    /// @param withdrawalAccountRef_ Reference of the cooperative withdrawal account.
    function initialize(
        address pool,
        IRoleRegistry factory,
        Signers calldata signers,
        PoolParams calldata params,
        address offRamp_,
        bytes32 withdrawalAccountRef_
    ) external initializer {
        if (pool == address(0) || address(factory) == address(0) || offRamp_ == address(0)) {
            revert ZeroAddress();
        }
        _validateParams(params);

        _pool = pool;
        _factory = factory;
        _params = params;
        _offRamp = offRamp_;
        _withdrawalAccountRef = withdrawalAccountRef_;

        // No external calls happen in this function, so the lint's reentrancy concern does not apply.
        // forge-lint: disable-start(reentrancy-events)
        emit ParamsSet(params);
        emit OffRampSet(offRamp_);
        emit WithdrawalAccountSet(withdrawalAccountRef_);
        // forge-lint: disable-end(reentrancy-events)

        _registerSigners(signers.officers, SignerRole.Officer);
        _registerSigners(signers.managers, SignerRole.Manager);
        _registerSigners(signers.supervisors, SignerRole.Supervisor);
    }

    /// @inheritdoc IPoolGovernance
    function roleOf(address account) external view returns (SignerRole) {
        return _roles[account];
    }

    /// @inheritdoc IPoolGovernance
    function getParams() external view returns (PoolParams memory) {
        return _params;
    }

    /// @inheritdoc IPoolGovernance
    function offRamp() external view returns (address) {
        return _offRamp;
    }

    /// @inheritdoc IPoolGovernance
    function withdrawalAccountRef() external view returns (bytes32) {
        return _withdrawalAccountRef;
    }

    /// @inheritdoc IPoolGovernance
    function nonceUsed(address signer, uint256 nonce) external view returns (bool) {
        return _nonceUsed[signer][nonce];
    }

    /// @inheritdoc IPoolGovernance
    function approvalDigest(Action action, bytes32 subject, bytes32 paramsHash, uint256 nonce, uint256 deadline)
        public
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(
            keccak256(abi.encode(APPROVAL_TYPEHASH, _pool, uint8(action), subject, paramsHash, nonce, deadline))
        );
    }

    /// @inheritdoc IPoolGovernance
    function verifyApprovals(
        Action action,
        bytes32 subject,
        bytes32 paramsHash,
        SignedApproval[] calldata approvals,
        SignerRole[] calldata required
    ) external onlyPool {
        uint256 count = approvals.length;
        if (count == 0) revert NoApprovals();
        if (count != required.length) revert ApprovalCountMismatch();

        for (uint256 i; i < count; ++i) {
            _verifyApproval(action, subject, paramsHash, approvals, i, required[i]);
        }
    }

    /// @dev Checks and consumes `approvals[index]` against the role required at that position.
    ///      Called in a loop over at most one approval per role, so the reverts here are bounded.
    // forge-lint: disable-next-item(require-revert-in-loop)
    function _verifyApproval(
        Action action,
        bytes32 subject,
        bytes32 paramsHash,
        SignedApproval[] calldata approvals,
        uint256 index,
        SignerRole requiredRole
    ) private {
        SignedApproval calldata approval = approvals[index];
        address signer = approval.signer;

        SignerRole role = _roles[signer];
        if (role == SignerRole.None) revert SignerNotRegistered(signer);
        if (requiredRole != SignerRole.None && requiredRole != role) revert WrongSignerRole(signer);
        if (_signedEarlier(approvals, index, signer)) revert DuplicateSigner(signer);

        // forge-lint: disable-next-line(block-timestamp)
        if (approval.deadline < block.timestamp) revert DeadlineExpired();
        if (_nonceUsed[signer][approval.nonce]) revert NonceAlreadyUsed(signer, approval.nonce);
        _nonceUsed[signer][approval.nonce] = true;

        bytes32 digest = approvalDigest(action, subject, paramsHash, approval.nonce, approval.deadline);
        if (!SignatureChecker.isValidSignatureNow(signer, digest, approval.signature)) {
            revert InvalidSignature(signer);
        }

        // The only external call is the ERC-1271 staticcall, which cannot change state or re-enter.
        // forge-lint: disable-next-line(reentrancy-events)
        emit ApprovalUsed(signer, action, subject, approval.nonce);
    }

    /// @dev Whether `signer` signed an approval before position `index`. Lists are tiny (one per role).
    function _signedEarlier(SignedApproval[] calldata approvals, uint256 index, address signer)
        private
        pure
        returns (bool)
    {
        for (uint256 j; j < index; ++j) {
            if (approvals[j].signer == signer) return true;
        }
        return false;
    }

    /// @dev Reverts unless every parameter is within its {Limits} bound.
    function _validateParams(PoolParams memory params) internal pure {
        if (
            params.aprBps[0] > Limits.MAX_APR_BPS || params.aprBps[1] > Limits.MAX_APR_BPS
                || params.aprBps[2] > Limits.MAX_APR_BPS || params.maxLoanBps == 0
                || params.maxLoanBps > Limits.MAX_MAX_LOAN_BPS || params.maxOverrideBps < Limits.MIN_MAX_OVERRIDE_BPS
                || params.withdrawDelay < Limits.MIN_WITHDRAW_DELAY || params.serviceFeeBps > Limits.MAX_SERVICE_FEE_BPS
                || params.singleApprovalLimit == 0
        ) revert InvalidParams();
    }

    /// @dev Registers `accounts` under `role`, keeping the per-role array and the role mapping.
    function _registerSigners(address[] calldata accounts, SignerRole role) private {
        uint256 count = accounts.length;
        if (count == 0 || count > Limits.MAX_SIGNERS_PER_ROLE) revert InvalidSignerCount();

        for (uint256 i; i < count; ++i) {
            _registerSigner(accounts[i], role);
        }
    }

    /// @dev Registers one signer; reverts on the zero address or an already registered one.
    ///      Called in a loop over at most {Limits.MAX_SIGNERS_PER_ROLE} signers.
    // forge-lint: disable-next-item(require-revert-in-loop)
    function _registerSigner(address account, SignerRole role) private {
        if (account == address(0)) revert ZeroAddress();
        if (_roles[account] != SignerRole.None) revert SignerAlreadyRegistered(account);

        _roles[account] = role;
        _signersByRole[role].push(account);
        // No external call is made here; the lint mistakes the storage `push` for one (it still fires
        // when the push and emit are reordered).
        // forge-lint: disable-next-line(reentrancy-events)
        emit SignerRegistered(account, role);
    }
}
