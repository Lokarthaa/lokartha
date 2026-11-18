// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IKoperasiPool} from "./interfaces/IKoperasiPool.sol";
import {IKoperasiPoolFactory} from "./interfaces/IKoperasiPoolFactory.sol";
import {IPoolGovernance} from "./interfaces/IPoolGovernance.sol";
import {MintKind, Roles} from "./types/LokarthaTypes.sol";

/// @title KoperasiPool
/// @notice Lending pool of one koperasi. Deposits arrive only as bridge mints into this contract;
///         the pool tracks cash and loans with stored counters, never from the token balance.
/// @dev Deployed once as an implementation and cloned (EIP-1167) per koperasi. Uses transient-storage
///      reentrancy protection because the constructor-based guard would not initialize a clone's storage.
contract KoperasiPool is IKoperasiPool, Initializable, ReentrancyGuardTransient {
    IKoperasiPoolFactory private _factory;
    IPoolGovernance private _governance;
    IERC20 private _token;
    bytes32 private _koperasiRef;
    address private _feeRecipient;

    bool private _paused;
    uint256 private _idleCash;
    uint256 private _outstandingPrincipal;
    uint256 private _pendingWithdrawals;

    /// @notice A deposit was credited to the pool.
    /// @param amount Amount credited, in token units.
    /// @param ref Single-use bridge reference of the deposit.
    event Funded(uint256 amount, bytes32 indexed ref);
    /// @notice The pool was paused by its own flag.
    /// @param by The pauser.
    event PoolPaused(address indexed by);
    /// @notice The pool's own pause flag was cleared.
    /// @param by The admin.
    event PoolUnpaused(address indexed by);

    /// @notice An address argument is zero.
    error ZeroAddress();
    /// @notice The caller is not the pool token.
    error NotToken();
    /// @notice The caller does not hold the PAUSER role.
    error NotPauser();
    /// @notice The caller does not hold the ADMIN role.
    error NotAdmin();
    /// @notice A deposit must not reference a loan.
    error DepositHasLoanId();
    /// @notice Repayments are not handled yet.
    error RepaymentNotSupported();

    constructor() {
        _disableInitializers();
    }

    /// @notice Set up a cloned pool.
    /// @param factory_ Factory that deployed the pool; source of roles and the global pause flag.
    /// @param governance_ Governance clone of this pool.
    /// @param token_ The MockIDRX token.
    /// @param koperasiRef_ Opaque reference of the koperasi.
    /// @param feeRecipient_ Recipient of service fees.
    function initialize(
        IKoperasiPoolFactory factory_,
        IPoolGovernance governance_,
        IERC20 token_,
        bytes32 koperasiRef_,
        address feeRecipient_
    ) external initializer {
        if (
            address(factory_) == address(0) || address(governance_) == address(0) || address(token_) == address(0)
                || feeRecipient_ == address(0)
        ) revert ZeroAddress();
        _factory = factory_;
        _governance = governance_;
        _token = token_;
        _koperasiRef = koperasiRef_;
        _feeRecipient = feeRecipient_;
    }

    /// @inheritdoc IKoperasiPool
    /// @dev Token only. Works while paused: the money is already in escrow.
    function onMint(uint256 amount, MintKind kind, bytes32 ref, bytes32 loanId) external nonReentrant {
        if (msg.sender != address(_token)) revert NotToken();
        if (kind == MintKind.Repayment) revert RepaymentNotSupported();
        if (loanId != bytes32(0)) revert DepositHasLoanId();

        _idleCash += amount;
        emit Funded(amount, ref);
    }

    /// @notice Pause this pool. PAUSER only.
    function pause() external {
        if (!_factory.hasRole(Roles.PAUSER, msg.sender)) revert NotPauser();
        _paused = true;
        emit PoolPaused(msg.sender);
    }

    /// @notice Clear this pool's own pause flag. ADMIN only. A global pause stays in force.
    function unpause() external {
        if (!_factory.hasRole(Roles.ADMIN, msg.sender)) revert NotAdmin();
        _paused = false;
        emit PoolUnpaused(msg.sender);
    }

    /// @inheritdoc IKoperasiPool
    function paused() public view returns (bool) {
        return _paused || _factory.globalPaused();
    }

    /// @inheritdoc IKoperasiPool
    function idleCash() external view returns (uint256) {
        return _idleCash;
    }

    /// @inheritdoc IKoperasiPool
    function outstandingPrincipal() external view returns (uint256) {
        return _outstandingPrincipal;
    }

    /// @inheritdoc IKoperasiPool
    function pendingWithdrawals() external view returns (uint256) {
        return _pendingWithdrawals;
    }

    /// @inheritdoc IKoperasiPool
    function poolValue() public view returns (uint256) {
        return _idleCash + _outstandingPrincipal;
    }

    /// @inheritdoc IKoperasiPool
    function feeRecipient() external view returns (address) {
        return _feeRecipient;
    }

    /// @inheritdoc IKoperasiPool
    function governance() external view returns (address) {
        return address(_governance);
    }

    /// @notice The factory that deployed this pool.
    /// @return The factory address.
    function factory() external view returns (address) {
        return address(_factory);
    }

    /// @notice The MockIDRX token held by this pool.
    /// @return The token address.
    function token() external view returns (address) {
        return address(_token);
    }

    /// @notice Opaque reference of the koperasi this pool belongs to.
    /// @return The koperasi reference.
    function koperasiRef() external view returns (bytes32) {
        return _koperasiRef;
    }
}
