// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {KoperasiPool} from "./KoperasiPool.sol";
import {MockIDRX} from "./MockIDRX.sol";
import {PoolGovernance} from "./PoolGovernance.sol";
import {IAttestationRegistry} from "./interfaces/IAttestationRegistry.sol";
import {IKoperasiPoolFactory} from "./interfaces/IKoperasiPoolFactory.sol";
import {IPoolGovernance} from "./interfaces/IPoolGovernance.sol";
import {IPoolRegistry} from "./interfaces/IPoolRegistry.sol";
import {IRoleRegistry} from "./interfaces/IRoleRegistry.sol";
import {InitialRoles, PoolParams, Roles, Score, Signers} from "./types/LokarthaTypes.sol";

/// @title KoperasiPoolFactory
/// @notice Holds Lokartha's global roles and the registry of koperasi pools. Each koperasi gets one
///         {KoperasiPool} clone and one {PoolGovernance} clone (EIP-1167), both initialized in the
///         creating transaction. The factory also hosts the scorer key and the global single-use
///         score nonces and loan ids, which pools consume, and the global pause switch.
contract KoperasiPoolFactory is AccessControl, EIP712, IKoperasiPoolFactory {
    /// @dev EIP-712 typehash of a credit score.
    bytes32 private constant SCORE_TYPEHASH = keccak256(
        "Score(bytes32 applicationRef,uint8 grade,uint256 recommendedLimit,uint8 recommendedMonths,bytes32 featureCommitment,bytes32 attestationsHash,bytes32 rulesVersion,uint256 nonce,uint256 deadline)"
    );

    /// @notice KoperasiPool implementation that is cloned.
    address public immutable POOL_IMPLEMENTATION;
    /// @notice PoolGovernance implementation that is cloned.
    address public immutable GOVERNANCE_IMPLEMENTATION;

    MockIDRX private immutable _TOKEN;
    IAttestationRegistry private immutable _ATTESTATIONS;

    /// @inheritdoc IKoperasiPoolFactory
    address public scorer;
    /// @inheritdoc IKoperasiPoolFactory
    bool public globalPaused;

    /// @notice The pool of a koperasi reference, zero when none exists.
    mapping(bytes32 koperasiRef => address pool) public poolOf;
    /// @inheritdoc IKoperasiPoolFactory
    mapping(address pool => address) public governanceOf;
    /// @inheritdoc IPoolRegistry
    mapping(address pool => bool) public isPool;
    /// @notice Whether a score nonce was consumed, across all pools.
    mapping(uint256 nonce => bool) public scoreNonceUsed;
    /// @notice Whether a loan id was consumed, across all pools.
    mapping(bytes32 loanId => bool) public loanIdUsed;

    mapping(address pool => address) private _feeRecipient;

    /// @notice A koperasi pool and its governance were created.
    /// @param koperasiRef Opaque reference of the koperasi.
    /// @param pool The pool clone.
    /// @param governance The governance clone.
    event PoolCreated(bytes32 indexed koperasiRef, address indexed pool, address indexed governance);
    /// @notice The scorer address changed.
    /// @param previous The old scorer.
    /// @param current The new scorer.
    event ScorerSet(address indexed previous, address indexed current);
    /// @notice Every pool was paused.
    /// @param by The pauser.
    event GlobalPaused(address indexed by);
    /// @notice The global pause was lifted.
    /// @param by The admin.
    event GlobalUnpaused(address indexed by);
    /// @notice A score signature was accepted and its nonce burned.
    /// @param digest The score digest.
    /// @param nonce The burned nonce.
    /// @param pool The pool that consumed it.
    event ScoreConsumed(bytes32 indexed digest, uint256 indexed nonce, address pool);
    /// @notice A loan id was registered.
    /// @param loanId The loan id.
    /// @param pool The pool that consumed it.
    event LoanIdConsumed(bytes32 indexed loanId, address indexed pool);

    /// @notice An address argument is zero.
    error ZeroAddress();
    /// @notice The off-ramp or fee recipient is a pool (registered, or the one being created) or its governance.
    /// @param destination The offending address.
    error PayoutDestinationIsPool(address destination);
    /// @notice The role admin and the operational admin must be different addresses.
    error RoleAdminIsAdmin();
    /// @notice The koperasi reference is zero.
    error ZeroRef();
    /// @notice A pool already exists for this koperasi reference.
    error KoperasiAlreadyExists(bytes32 koperasiRef);
    /// @notice The caller is not a registered pool.
    error NotPool();
    /// @notice The score signature is not the scorer's.
    error InvalidScoreSignature();
    /// @notice The score deadline passed.
    error ScoreExpired(uint256 deadline);
    /// @notice The score nonce was already used.
    error ScoreNonceUsed(uint256 nonce);
    /// @notice The loan id was already used.
    error LoanIdUsed(bytes32 loanId);
    /// @notice The loan id is zero.
    error ZeroLoanId();

    /// @dev Restricts a function to registered pools.
    modifier onlyPool() {
        if (!isPool[msg.sender]) revert NotPool();
        _;
    }

    /// @dev The role admin (a cold key) holds only DEFAULT_ADMIN_ROLE: it grants and revokes every role and sets the
    ///      scorer, but cannot create pools or unpause. The operational admin holds only {Roles.ADMIN}, so it cannot
    ///      grant itself OPERATOR or BRIDGE. The other roles are handed out here, once, to `initialRoles`.
    /// @param roleAdmin Receives DEFAULT_ADMIN_ROLE only, nonzero and different from `admin`.
    /// @param admin Receives {Roles.ADMIN} only, nonzero.
    /// @param initialRoles Initial holders of {Roles.OPERATOR}, {Roles.BRIDGE} and {Roles.PAUSER}, all nonzero.
    /// @param poolImpl KoperasiPool implementation to clone.
    /// @param governanceImpl PoolGovernance implementation to clone.
    /// @param token_ The MockIDRX token the pools hold.
    /// @param attestations_ The attestation registry.
    /// @param scorer_ Initial scorer address.
    constructor(
        address roleAdmin,
        address admin,
        InitialRoles memory initialRoles,
        address poolImpl,
        address governanceImpl,
        MockIDRX token_,
        IAttestationRegistry attestations_,
        address scorer_
    ) EIP712("Lokartha Pool Factory", "1") {
        if (
            roleAdmin == address(0) || admin == address(0) || initialRoles.operator == address(0)
                || initialRoles.bridge == address(0) || initialRoles.pauser == address(0) || poolImpl == address(0)
                || governanceImpl == address(0) || address(token_) == address(0) || address(attestations_) == address(0)
                || scorer_ == address(0)
        ) revert ZeroAddress();
        if (roleAdmin == admin) revert RoleAdminIsAdmin();
        POOL_IMPLEMENTATION = poolImpl;
        GOVERNANCE_IMPLEMENTATION = governanceImpl;
        _TOKEN = token_;
        _ATTESTATIONS = attestations_;
        scorer = scorer_;
        _grantRole(DEFAULT_ADMIN_ROLE, roleAdmin);
        _grantRole(Roles.ADMIN, admin);
        _grantRole(Roles.OPERATOR, initialRoles.operator);
        _grantRole(Roles.BRIDGE, initialRoles.bridge);
        _grantRole(Roles.PAUSER, initialRoles.pauser);
        emit ScorerSet(address(0), scorer_);
    }

    /// @notice Create the pool and governance clones of a koperasi. ADMIN only.
    /// @dev Both clones are initialized in this transaction; a bare clone's `initialize` is open to anyone.
    ///      The off-ramp and fee recipient cannot be a registered pool or the new pool or governance clone.
    /// @param koperasiRef Opaque reference of the koperasi, nonzero and unique.
    /// @param signers Initial cooperative signers.
    /// @param params Initial pool parameters.
    /// @param offRamp Off-ramp address payouts go to, nonzero.
    /// @param feeRecipient Recipient of service fees, nonzero.
    /// @param withdrawalAccountRef Reference of the cooperative withdrawal account.
    /// @return pool The new pool.
    /// @return governance The new governance.
    function createPool(
        bytes32 koperasiRef,
        Signers calldata signers,
        PoolParams calldata params,
        address offRamp,
        address feeRecipient,
        bytes32 withdrawalAccountRef
    ) external onlyRole(Roles.ADMIN) returns (address pool, address governance) {
        if (koperasiRef == bytes32(0)) revert ZeroRef();
        if (offRamp == address(0) || feeRecipient == address(0)) revert ZeroAddress();
        if (poolOf[koperasiRef] != address(0)) revert KoperasiAlreadyExists(koperasiRef);
        if (isPool[offRamp]) revert PayoutDestinationIsPool(offRamp);
        if (isPool[feeRecipient]) revert PayoutDestinationIsPool(feeRecipient);

        pool = Clones.clone(POOL_IMPLEMENTATION);
        governance = Clones.clone(GOVERNANCE_IMPLEMENTATION);
        // Payouts to a pool or governance clone would strand the funds, or let them re-enter as a deposit.
        _requireNotClone(offRamp, pool, governance);
        _requireNotClone(feeRecipient, pool, governance);

        poolOf[koperasiRef] = pool;
        governanceOf[pool] = governance;
        // forge-lint: disable-next-line(missing-events-access-control)
        isPool[pool] = true; // PoolCreated below announces the registration
        _feeRecipient[pool] = feeRecipient;
        // forge-lint: disable-next-line(reentrancy-events)
        emit PoolCreated(koperasiRef, pool, governance);

        PoolGovernance(governance).initialize(pool, this, signers, params, offRamp, withdrawalAccountRef);
        KoperasiPool(pool)
            .initialize(this, IPoolGovernance(governance), IERC20(address(_TOKEN)), koperasiRef, feeRecipient);
    }

    /// @dev Reverts when `destination` is the new pool or its governance.
    function _requireNotClone(address destination, address pool, address governance) private pure {
        if (destination == pool || destination == governance) revert PayoutDestinationIsPool(destination);
    }

    /// @notice Replace the scorer address. DEFAULT_ADMIN_ROLE only.
    /// @param newScorer The new scorer, nonzero.
    function setScorer(address newScorer) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (newScorer == address(0)) revert ZeroAddress();
        emit ScorerSet(scorer, newScorer);
        scorer = newScorer;
    }

    /// @notice Pause every pool. PAUSER only.
    function pauseAll() external onlyRole(Roles.PAUSER) {
        globalPaused = true;
        emit GlobalPaused(msg.sender);
    }

    /// @notice Lift the global pause. ADMIN only. Pools paused individually stay paused.
    function unpauseAll() external onlyRole(Roles.ADMIN) {
        globalPaused = false;
        emit GlobalUnpaused(msg.sender);
    }

    /// @inheritdoc IKoperasiPoolFactory
    function scoreDigest(Score calldata s) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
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
            )
        );
    }

    /// @inheritdoc IKoperasiPoolFactory
    /// @dev Reverts when the deadline passed, the nonce was used, or the signer is not {scorer}.
    function consumeScore(Score calldata s, bytes calldata sig) external onlyPool returns (bytes32 digest) {
        // forge-lint: disable-next-line(block-timestamp)
        if (s.deadline < block.timestamp) revert ScoreExpired(s.deadline);
        if (scoreNonceUsed[s.nonce]) revert ScoreNonceUsed(s.nonce);
        digest = scoreDigest(s);
        // The error is checked below; the third return value (the error argument) is not needed.
        // slither-disable-next-line unused-return
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(digest, sig);
        if (err != ECDSA.RecoverError.NoError || signer != scorer) revert InvalidScoreSignature();

        scoreNonceUsed[s.nonce] = true;
        // forge-lint: disable-next-line(reentrancy-events)
        emit ScoreConsumed(digest, s.nonce, msg.sender);
    }

    /// @inheritdoc IKoperasiPoolFactory
    function consumeLoanId(bytes32 loanId) external onlyPool {
        if (loanId == bytes32(0)) revert ZeroLoanId();
        if (loanIdUsed[loanId]) revert LoanIdUsed(loanId);
        loanIdUsed[loanId] = true;
        emit LoanIdConsumed(loanId, msg.sender);
    }

    /// @inheritdoc IPoolRegistry
    function offRampOf(address pool) external view returns (address) {
        address governance = governanceOf[pool];
        if (governance == address(0)) return address(0);
        return IPoolGovernance(governance).offRamp();
    }

    /// @inheritdoc IPoolRegistry
    function feeRecipientOf(address pool) external view returns (address) {
        return _feeRecipient[pool];
    }

    /// @inheritdoc IKoperasiPoolFactory
    function token() external view returns (address) {
        return address(_TOKEN);
    }

    /// @inheritdoc IKoperasiPoolFactory
    function attestations() external view returns (address) {
        return address(_ATTESTATIONS);
    }

    /// @inheritdoc IRoleRegistry
    function hasRole(bytes32 role, address account) public view override(AccessControl, IRoleRegistry) returns (bool) {
        return super.hasRole(role, account);
    }
}
