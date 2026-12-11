// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {IKoperasiPool} from "./interfaces/IKoperasiPool.sol";
import {IPoolGovernance} from "./interfaces/IPoolGovernance.sol";
import {IPoolRegistry} from "./interfaces/IPoolRegistry.sol";
import {IRoleRegistry} from "./interfaces/IRoleRegistry.sol";
import {
    Action,
    ChangeKind,
    Limits,
    PoolParams,
    Roles,
    SignedApproval,
    SignerRole,
    Signers
} from "./types/LokarthaTypes.sol";

/// @title PoolGovernance
/// @notice Per-pool signer registry, parameter store and EIP-712 approval verifier. The koperasi's
///         officers, managers and supervisors never send transactions: the pool hands their signed
///         approvals to this contract and acts on the result.
///         Signer, parameter, withdrawal-account and off-ramp changes are proposed by an operator with
///         manager and supervisor approval, wait {Limits.CHANGE_DELAY}, and can be cancelled by any signer.
///         Lost signers are replaced through a {Limits.RECOVERY_DELAY} recovery that any old Manager or Supervisor can cancel.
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

    /// @dev A proposed change waiting out its delay. `executableAt == 0` means no such change.
    ///      `epoch` is the signer epoch it was proposed under; a recovery voids it.
    struct PendingChange {
        ChangeKind kind;
        uint256 epoch;
        uint256 executableAt;
        bytes payload;
    }

    uint256 private _proposalCount;
    /// @dev Incremented by every executed recovery; changes proposed by an earlier signer set go stale.
    uint256 private _signerEpoch;
    mapping(bytes32 changeId => PendingChange change) private _changes;

    /// @dev Timestamp of the last executed recovery, zero when none ran.
    uint256 private _recoveredAt;

    uint256 private _recoveryCount;
    bytes32 private _recoveryId;
    uint256 private _recoveryExecutableAt;
    Signers private _recoverySigners;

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
    /// @notice A signer was removed.
    /// @param account The signer.
    /// @param role The role it held.
    event SignerRemoved(address indexed account, SignerRole indexed role);
    /// @notice A change was proposed and starts its delay.
    /// @param changeId Identifier of the change.
    /// @param kind Kind of change.
    /// @param payload ABI-encoded change payload.
    /// @param executableAt First timestamp the change can be executed.
    event ChangeProposed(bytes32 indexed changeId, ChangeKind indexed kind, bytes payload, uint256 executableAt);
    /// @notice A pending change was executed.
    /// @param changeId Identifier of the change.
    event ChangeExecuted(bytes32 indexed changeId);
    /// @notice A pending change was cancelled.
    /// @param changeId Identifier of the change.
    /// @param by The signer that cancelled it.
    event ChangeCancelled(bytes32 indexed changeId, address indexed by);
    /// @notice A signer recovery was proposed and starts its delay.
    /// @param recoveryId Identifier of the recovery.
    /// @param executableAt First timestamp the recovery can be executed.
    event RecoveryProposed(bytes32 indexed recoveryId, uint256 executableAt);
    /// @notice The pending recovery was executed and all signers were replaced.
    /// @param recoveryId Identifier of the recovery.
    event RecoveryExecuted(bytes32 indexed recoveryId);
    /// @notice The pending recovery was cancelled.
    /// @param recoveryId Identifier of the recovery.
    /// @param by The old signer that cancelled it.
    event RecoveryCancelled(bytes32 indexed recoveryId, address indexed by);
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
    /// @notice The caller does not hold the OPERATOR role.
    error NotOperator();
    /// @notice The caller does not hold the ADMIN role.
    error NotAdmin();
    /// @notice The pool is paused; changes and recoveries cannot be executed.
    error PoolPaused();
    /// @notice No pending change has this id.
    error ChangeNotPending();
    /// @notice The change was proposed by a signer set that a recovery has since replaced.
    error StaleChange();
    /// @notice The change kind is not supported.
    error InvalidChangeKind();
    /// @notice The payout destination cannot be changed until `until`, because signers were recovered recently.
    /// @param until First timestamp a SetOffRamp or SetWithdrawalAccount change can be proposed.
    error RecoveryCooldown(uint256 until);
    /// @notice The new off-ramp is a registered pool.
    /// @param destination The offending address.
    error PayoutDestinationIsPool(address destination);
    /// @notice A signer cannot cancel the change that removes itself.
    error CannotCancelOwnRemoval();
    /// @notice The delay of the change or recovery has not elapsed.
    error TimelockNotElapsed();
    /// @notice A signer cannot be added with {SignerRole.None}.
    error InvalidSignerRole();
    /// @notice A recovery is already pending.
    error RecoveryAlreadyPending();
    /// @notice No recovery is pending.
    error NoPendingRecovery();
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

    modifier onlyOperator() {
        if (!_factory.hasRole(Roles.OPERATOR, msg.sender)) revert NotOperator();
        _;
    }

    modifier onlyAdmin() {
        if (!_factory.hasRole(Roles.ADMIN, msg.sender)) revert NotAdmin();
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
        _verifyApprovals(action, subject, paramsHash, approvals, required);
    }

    /// @inheritdoc IPoolGovernance
    function recoveredAt() external view returns (uint256) {
        return _recoveredAt;
    }

    /// @inheritdoc IPoolGovernance
    function pendingChange(bytes32 changeId) external view returns (ChangeKind, bytes memory, uint256) {
        PendingChange storage change = _changes[changeId];
        return (change.kind, change.payload, change.executableAt);
    }

    /// @inheritdoc IPoolGovernance
    function pendingRecovery() external view returns (bytes32, uint256) {
        return (_recoveryId, _recoveryExecutableAt);
    }

    /// @inheritdoc IPoolGovernance
    function proposeChange(ChangeKind kind, bytes calldata payload, SignedApproval[] calldata approvals)
        external
        onlyOperator
        returns (bytes32 changeId)
    {
        _validatePayload(kind, payload);
        _requireNoRecoveryCooldown(kind);

        SignerRole[] memory required = new SignerRole[](2);
        required[0] = SignerRole.Manager;
        required[1] = SignerRole.Supervisor;
        bytes32 payloadHash = keccak256(payload);
        _verifyApprovals(
            Action.ProposeChange, keccak256(abi.encode(kind, payloadHash)), bytes32(0), approvals, required
        );

        changeId = keccak256(abi.encode(kind, payloadHash, _proposalCount++));
        // forge-lint: disable-next-line(block-timestamp)
        uint256 executableAt = block.timestamp + Limits.CHANGE_DELAY;
        _changes[changeId] =
            PendingChange({kind: kind, epoch: _signerEpoch, executableAt: executableAt, payload: payload});
        // The only external call is the ERC-1271 staticcall, which cannot change state or re-enter.
        // forge-lint: disable-next-line(reentrancy-events)
        emit ChangeProposed(changeId, kind, payload, executableAt);
    }

    /// @inheritdoc IPoolGovernance
    function executeChange(bytes32 changeId) external onlyOperator {
        PendingChange memory change = _changes[changeId];
        if (change.executableAt == 0) revert ChangeNotPending();
        if (change.epoch != _signerEpoch) revert StaleChange();
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp < change.executableAt) revert TimelockNotElapsed();
        if (IKoperasiPool(_pool).paused()) revert PoolPaused();

        delete _changes[changeId];
        _validatePayload(change.kind, change.payload);
        _applyChange(change.kind, change.payload);
        emit ChangeExecuted(changeId);
    }

    /// @inheritdoc IPoolGovernance
    function cancelChange(bytes32 changeId, SignedApproval calldata approval) external {
        PendingChange storage change = _changes[changeId];
        if (change.executableAt == 0) revert ChangeNotPending();
        _verifyApproval(Action.CancelChange, changeId, bytes32(0), approval, SignerRole.None, false);
        // A signer about to be removed must not be able to veto its own removal.
        if (change.kind == ChangeKind.RemoveSigner && abi.decode(change.payload, (address)) == approval.signer) {
            revert CannotCancelOwnRemoval();
        }

        delete _changes[changeId];
        // The only external call is the ERC-1271 staticcall, which cannot change state or re-enter.
        // forge-lint: disable-next-line(reentrancy-events)
        emit ChangeCancelled(changeId, approval.signer);
    }

    /// @inheritdoc IPoolGovernance
    function proposeRecovery(Signers calldata newSigners) external onlyAdmin returns (bytes32 recoveryId) {
        if (_recoveryId != bytes32(0)) revert RecoveryAlreadyPending();
        _validateSigners(newSigners);

        recoveryId = keccak256(abi.encode(keccak256(abi.encode(newSigners)), _recoveryCount++));
        // forge-lint: disable-next-line(block-timestamp)
        uint256 executableAt = block.timestamp + Limits.RECOVERY_DELAY;
        _recoveryId = recoveryId;
        _recoveryExecutableAt = executableAt;
        _recoverySigners = newSigners;
        emit RecoveryProposed(recoveryId, executableAt);
    }

    /// @inheritdoc IPoolGovernance
    function executeRecovery() external onlyOperator {
        bytes32 recoveryId = _recoveryId;
        if (recoveryId == bytes32(0)) revert NoPendingRecovery();
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp < _recoveryExecutableAt) revert TimelockNotElapsed();
        if (IKoperasiPool(_pool).paused()) revert PoolPaused();

        Signers memory newSigners = _recoverySigners;
        delete _recoveryId;
        delete _recoveryExecutableAt;
        delete _recoverySigners;

        // Everything the old signers queued dies with them, and the payout destination is frozen for a while so
        // the new signers cannot redirect funds before anyone can react.
        ++_signerEpoch;
        _recoveredAt = block.timestamp;
        _clearSigners();
        _registerAll(newSigners.officers, SignerRole.Officer);
        _registerAll(newSigners.managers, SignerRole.Manager);
        _registerAll(newSigners.supervisors, SignerRole.Supervisor);
        emit RecoveryExecuted(recoveryId);
    }

    /// @inheritdoc IPoolGovernance
    function cancelRecovery(SignedApproval calldata approval) external {
        bytes32 recoveryId = _recoveryId;
        if (recoveryId == bytes32(0)) revert NoPendingRecovery();
        _verifyApproval(Action.CancelRecovery, recoveryId, bytes32(0), approval, SignerRole.None, false);
        // One Officer alone must not be able to stall every recovery: Manager or Supervisor only.
        SignerRole role = _roles[approval.signer];
        if (role != SignerRole.Manager && role != SignerRole.Supervisor) revert WrongSignerRole(approval.signer);

        delete _recoveryId;
        delete _recoveryExecutableAt;
        delete _recoverySigners;
        // The only external call is the ERC-1271 staticcall, which cannot change state or re-enter.
        // forge-lint: disable-next-line(reentrancy-events)
        emit RecoveryCancelled(recoveryId, approval.signer);
    }

    /// @dev Reverts when `kind` moves the payout destination and a recovery executed less than
    ///      {Limits.RECOVERY_COOLDOWN} ago. Other kinds are unaffected.
    function _requireNoRecoveryCooldown(ChangeKind kind) private view {
        if (kind != ChangeKind.SetOffRamp && kind != ChangeKind.SetWithdrawalAccount) return;
        uint256 until = _recoveredAt + Limits.RECOVERY_COOLDOWN;
        // forge-lint: disable-next-line(block-timestamp)
        if (_recoveredAt != 0 && block.timestamp < until) revert RecoveryCooldown(until);
    }

    /// @dev Verifies `approvals` positionally against `required`, consuming each nonce.
    function _verifyApprovals(
        Action action,
        bytes32 subject,
        bytes32 paramsHash,
        SignedApproval[] calldata approvals,
        SignerRole[] memory required
    ) private {
        uint256 count = approvals.length;
        if (count == 0) revert NoApprovals();
        if (count != required.length) revert ApprovalCountMismatch();

        for (uint256 i; i < count; ++i) {
            bool duplicate = _signedEarlier(approvals, i, approvals[i].signer);
            _verifyApproval(action, subject, paramsHash, approvals[i], required[i], duplicate);
        }
    }

    /// @dev Checks and consumes one approval against `requiredRole`. `duplicate` is true when the same
    ///      signer already appears earlier in the list being verified.
    ///      Called in a loop over at most one approval per role, so the reverts here are bounded.
    // forge-lint: disable-next-item(require-revert-in-loop)
    function _verifyApproval(
        Action action,
        bytes32 subject,
        bytes32 paramsHash,
        SignedApproval calldata approval,
        SignerRole requiredRole,
        bool duplicate
    ) private {
        address signer = approval.signer;

        SignerRole role = _roles[signer];
        if (role == SignerRole.None) revert SignerNotRegistered(signer);
        if (requiredRole != SignerRole.None && requiredRole != role) revert WrongSignerRole(signer);
        if (duplicate) revert DuplicateSigner(signer);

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
            !_isLoanRate(params.aprBps[0]) || !_isLoanRate(params.aprBps[1]) || !_isLoanRate(params.aprBps[2])
                || params.maxLoanBps == 0 || params.maxLoanBps > Limits.MAX_MAX_LOAN_BPS
                || params.maxOverrideBps < Limits.MIN_MAX_OVERRIDE_BPS
                || params.withdrawDelay < Limits.MIN_WITHDRAW_DELAY || params.serviceFeeBps > Limits.MAX_SERVICE_FEE_BPS
                || params.singleApprovalLimit == 0
        ) revert InvalidParams();
    }

    /// @dev Whether `aprBps` is a rate a loan may carry: {Limits.MIN_APR_BPS} to {Limits.MAX_APR_BPS}.
    function _isLoanRate(uint16 aprBps) private pure returns (bool) {
        return aprBps >= Limits.MIN_APR_BPS && aprBps <= Limits.MAX_APR_BPS;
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
        address[] storage list = _signersByRole[role];
        if (list.length >= Limits.MAX_SIGNERS_PER_ROLE) revert InvalidSignerCount();

        _roles[account] = role;
        list.push(account);
        // No external call is made here; the lint mistakes the storage `push` for one (it still fires
        // when the push and emit are reordered).
        // forge-lint: disable-next-line(reentrancy-events)
        emit SignerRegistered(account, role);
    }

    /// @dev Registers every account of a role list (after a recovery cleared the old signers).
    function _registerAll(address[] memory accounts, SignerRole role) private {
        for (uint256 i; i < accounts.length; ++i) {
            _registerSigner(accounts[i], role);
        }
    }

    /// @dev Removes `account`; reverts when it is not a signer or is the last one of its role.
    function _removeSigner(address account) private {
        SignerRole role = _roles[account];
        if (role == SignerRole.None) revert SignerNotRegistered(account);

        address[] storage list = _signersByRole[role];
        uint256 count = list.length;
        if (count == 1) revert InvalidSignerCount();

        for (uint256 i; i < count; ++i) {
            if (list[i] == account) {
                list[i] = list[count - 1];
                break;
            }
        }
        list.pop();
        delete _roles[account];
        emit SignerRemoved(account, role);
    }

    /// @dev Removes every signer of every role. Bounded by {Limits.MAX_SIGNERS_PER_ROLE} per role.
    function _clearSigners() private {
        for (uint8 r = uint8(SignerRole.Officer); r <= uint8(SignerRole.Supervisor); ++r) {
            SignerRole role = SignerRole(r);
            address[] storage list = _signersByRole[role];
            for (uint256 i; i < list.length; ++i) {
                delete _roles[list[i]];
                emit SignerRemoved(list[i], role);
            }
            delete _signersByRole[role];
        }
    }

    /// @dev Reverts unless `signers` has 1 to {Limits.MAX_SIGNERS_PER_ROLE} distinct, nonzero addresses
    ///      per role and no address in two roles. A recovery that could not execute would block every
    ///      later recovery, so this runs at proposal time.
    function _validateSigners(Signers calldata signers) private pure {
        address[] memory seen = new address[](3 * Limits.MAX_SIGNERS_PER_ROLE);
        uint256 used = _collectSigners(signers.officers, seen, 0);
        used = _collectSigners(signers.managers, seen, used);
        _collectSigners(signers.supervisors, seen, used);
    }

    /// @dev Appends `accounts` to `seen` from `used`, rejecting a bad count, a zero or a repeated address.
    ///      Bounded by {Limits.MAX_SIGNERS_PER_ROLE} per role, so the reverts in the loops are bounded.
    // forge-lint: disable-next-item(require-revert-in-loop)
    function _collectSigners(address[] calldata accounts, address[] memory seen, uint256 used)
        private
        pure
        returns (uint256)
    {
        uint256 count = accounts.length;
        if (count == 0 || count > Limits.MAX_SIGNERS_PER_ROLE) revert InvalidSignerCount();

        for (uint256 i; i < count; ++i) {
            address account = accounts[i];
            if (account == address(0)) revert ZeroAddress();
            for (uint256 j; j < used; ++j) {
                if (seen[j] == account) revert SignerAlreadyRegistered(account);
            }
            seen[used++] = account;
        }
        return used;
    }

    /// @dev Reverts unless `payload` decodes for `kind` and its values are valid on their own. A new off-ramp must not
    ///      be a registered pool (checked against the factory, at proposal and again at execution).
    ///      State-dependent checks (existing role, last signer of a role) run at execution.
    function _validatePayload(ChangeKind kind, bytes memory payload) private view {
        if (kind == ChangeKind.AddSigner) {
            (address account, SignerRole role) = abi.decode(payload, (address, SignerRole));
            if (account == address(0)) revert ZeroAddress();
            if (role == SignerRole.None) revert InvalidSignerRole();
        } else if (kind == ChangeKind.RemoveSigner) {
            abi.decode(payload, (address));
        } else if (kind == ChangeKind.SetParams) {
            _validateParams(abi.decode(payload, (PoolParams)));
        } else if (kind == ChangeKind.SetWithdrawalAccount) {
            abi.decode(payload, (bytes32));
        } else if (kind == ChangeKind.SetOffRamp) {
            address newOffRamp = abi.decode(payload, (address));
            if (newOffRamp == address(0)) revert ZeroAddress();
            if (IPoolRegistry(address(_factory)).isPool(newOffRamp)) revert PayoutDestinationIsPool(newOffRamp);
        } else {
            revert InvalidChangeKind();
        }
    }

    /// @dev Applies a change whose payload passed {_validatePayload}.
    function _applyChange(ChangeKind kind, bytes memory payload) private {
        if (kind == ChangeKind.AddSigner) {
            (address account, SignerRole role) = abi.decode(payload, (address, SignerRole));
            _registerSigner(account, role);
        } else if (kind == ChangeKind.RemoveSigner) {
            _removeSigner(abi.decode(payload, (address)));
        } else if (kind == ChangeKind.SetParams) {
            PoolParams memory params = abi.decode(payload, (PoolParams));
            _params = params;
            emit ParamsSet(params);
        } else if (kind == ChangeKind.SetWithdrawalAccount) {
            bytes32 ref = abi.decode(payload, (bytes32));
            _withdrawalAccountRef = ref;
            emit WithdrawalAccountSet(ref);
        } else {
            // Only SetOffRamp is left: {_validatePayload} rejects any other kind.
            address newOffRamp = abi.decode(payload, (address));
            _offRamp = newOffRamp;
            emit OffRampSet(newOffRamp);
        }
    }
}
