// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IPoolRegistry} from "./interfaces/IPoolRegistry.sol";
import {IKoperasiPool} from "./interfaces/IKoperasiPool.sol";
import {MintKind, Roles} from "./types/LokarthaTypes.sol";

/// @title MockIDRX
/// @notice Testnet stand-in for IDRX (2 decimals, 1 Rupiah = 100 units). Supply is created only
///         by the bridge, only into registered pools, and destroyed only from a pool's off-ramp
///         or fee-recipient balance.
/// @dev Besides pools, the bridge can mint to a user's wallet ({mintToWallet}) and a holder can burn their own
///      tokens to cash out ({redeem}); both are for level 1 direct loans, which do not use a pool.
///      Every bridge reference is single-use across deposits, repayments and burns. Transfers into
///      registered pools are blocked so balances can only reach a pool through {mintToPool}.
contract MockIDRX is ERC20, ReentrancyGuard {
    /// @notice Address allowed to set the registry, once.
    address public immutable deployer;

    /// @notice Registry used for role and pool checks. Zero until {setRegistry}.
    IPoolRegistry public registry;

    /// @notice Whether a bridge reference was already consumed by a mint or a burn.
    mapping(bytes32 ref => bool) public refUsed;

    /// @notice The caller is not the deployer.
    error NotDeployer();
    /// @notice The registry was already set.
    error RegistryAlreadySet();
    /// @notice The registry has not been set yet.
    error RegistryNotSet();
    /// @notice The registry address is zero.
    error ZeroAddress();
    /// @notice The caller does not hold the BRIDGE role.
    error NotBridge();
    /// @notice The target is not a registered pool.
    error NotAPool();
    /// @notice The reference was already used.
    error RefAlreadyUsed();
    /// @notice The holder is neither the pool's off-ramp nor its fee recipient.
    error InvalidBurnHolder();
    /// @notice Tokens cannot be transferred into a registered pool.
    error TransferToPoolNotAllowed();
    /// @notice A pool cannot be the target or the source of a wallet mint or redemption.
    error PoolNotAWallet();
    /// @notice The redemption is not waiting for a payout.
    error RedemptionNotPending();

    /// @notice The registry was set.
    /// @param registry The registry address.
    event RegistrySet(address indexed registry);
    /// @notice Tokens were minted into a pool.
    /// @param pool Receiving pool.
    /// @param amount Amount minted.
    /// @param kind Deposit or repayment.
    /// @param ref Single-use bridge reference.
    /// @param loanId Loan id for repayments, zero for deposits.
    event PoolMint(address indexed pool, uint256 amount, MintKind kind, bytes32 indexed ref, bytes32 loanId);
    /// @notice Tokens were burned from a pool's off-ramp or fee recipient.
    /// @param pool Pool the holder belongs to.
    /// @param holder Address whose balance was burned.
    /// @param amount Amount burned.
    /// @param ref Single-use bridge reference.
    event OffRampBurn(address indexed pool, address indexed holder, uint256 amount, bytes32 indexed ref);

    /// @notice Tokens were minted into a user's wallet.
    /// @param to Receiving wallet.
    /// @param amount Amount minted.
    /// @param ref Single-use bridge reference.
    event WalletMint(address indexed to, uint256 amount, bytes32 indexed ref);
    /// @notice A holder burned their own tokens to be paid out in Rupiah.
    /// @param holder Address whose balance was burned.
    /// @param amount Amount burned.
    /// @param redemptionId Id the off-ramp pays against: a hash of the holder and their redemption count.
    event Redeemed(address indexed holder, uint256 amount, bytes32 indexed redemptionId);
    /// @notice The Rupiah payout of a redemption went through.
    event RedemptionSettled(bytes32 indexed redemptionId);
    /// @notice The payout failed and the tokens were returned to the holder.
    event RedemptionReversed(bytes32 indexed redemptionId, address indexed holder, uint256 amount);

    /// @notice Where a redemption stands.
    enum RedemptionStatus {
        None,
        Pending,
        Settled,
        Reversed
    }

    /// @notice A redemption: tokens burned, waiting for the Rupiah payout.
    struct Redemption {
        address holder;
        uint256 amount;
        RedemptionStatus status;
    }

    /// @notice How many times each holder redeemed; part of the next redemption id.
    mapping(address holder => uint256) public redemptions;
    /// @notice Redemptions by id.
    mapping(bytes32 redemptionId => Redemption) public redemptionOf;

    /// @param deployer_ Address allowed to call {setRegistry} once.
    constructor(address deployer_) ERC20("Mock IDRX", "mIDRX") {
        if (deployer_ == address(0)) revert ZeroAddress();
        deployer = deployer_;
    }

    /// @notice Sets the registry. Callable once, by the deployer only.
    /// @param registry_ Registry providing roles and the pool list.
    function setRegistry(IPoolRegistry registry_) external {
        if (msg.sender != deployer) revert NotDeployer();
        if (address(registry) != address(0)) revert RegistryAlreadySet();
        if (address(registry_) == address(0)) revert ZeroAddress();
        registry = registry_;
        emit RegistrySet(address(registry_));
    }

    /// @notice Mints `amount` to a registered pool and notifies it. BRIDGE only.
    /// @param pool Registered pool receiving the tokens.
    /// @param amount Amount to mint, in token units.
    /// @param kind Deposit or repayment.
    /// @param ref Single-use bridge reference.
    /// @param loanId Loan id for repayments, zero for deposits.
    function mintToPool(address pool, uint256 amount, MintKind kind, bytes32 ref, bytes32 loanId)
        external
        nonReentrant
    {
        IPoolRegistry reg = _requireBridge();
        if (!reg.isPool(pool)) revert NotAPool();
        _useRef(ref);

        _mint(pool, amount);
        emit PoolMint(pool, amount, kind, ref, loanId);
        IKoperasiPool(pool).onMint(amount, kind, ref, loanId);
    }

    /// @notice Burns `amount` from `holder`, which must be the pool's off-ramp or fee recipient.
    ///         BRIDGE only.
    /// @param pool Registered pool the holder belongs to.
    /// @param holder The pool's off-ramp or fee recipient.
    /// @param amount Amount to burn, in token units.
    /// @param ref Single-use bridge reference.
    function burnFrom(address pool, address holder, uint256 amount, bytes32 ref) external nonReentrant {
        IPoolRegistry reg = _requireBridge();
        if (!reg.isPool(pool)) revert NotAPool();
        if (holder == address(0) || (holder != reg.offRampOf(pool) && holder != reg.feeRecipientOf(pool))) {
            revert InvalidBurnHolder();
        }
        _useRef(ref);

        _burn(holder, amount);
        emit OffRampBurn(pool, holder, amount, ref);
    }

    /// @notice Mints `amount` to a user's wallet. BRIDGE only. A top-up paid in Rupiah ends here.
    /// @param to Wallet receiving the tokens; not a registered pool.
    /// @param amount Amount to mint, in token units.
    /// @param ref Single-use bridge reference.
    function mintToWallet(address to, uint256 amount, bytes32 ref) external nonReentrant {
        IPoolRegistry reg = _requireBridge();
        if (reg.isPool(to)) revert PoolNotAWallet();
        _useRef(ref);

        _mint(to, amount);
        emit WalletMint(to, amount, ref);
    }

    /// @notice Burns the caller's own tokens so the off-ramp pays out Rupiah. The caller cannot choose
    ///         the id, so nobody can use up a reference the bridge is about to use.
    /// @param amount Amount to burn, in token units.
    /// @return redemptionId Id the off-ramp pays against.
    function redeem(uint256 amount) external returns (bytes32 redemptionId) {
        IPoolRegistry reg = registry;
        if (address(reg) == address(0)) revert RegistryNotSet();
        if (reg.isPool(msg.sender)) revert PoolNotAWallet();

        redemptionId = keccak256(abi.encode(msg.sender, redemptions[msg.sender]++));
        redemptionOf[redemptionId] = Redemption(msg.sender, amount, RedemptionStatus.Pending);
        _burn(msg.sender, amount);
        emit Redeemed(msg.sender, amount, redemptionId);
    }

    /// @notice Records that the Rupiah payout of a redemption went through. BRIDGE only. After this the
    ///         redemption can no longer be reversed.
    /// @param redemptionId Id from {redeem}.
    function settleRedemption(bytes32 redemptionId) external {
        _requireBridge();
        Redemption storage r = redemptionOf[redemptionId];
        if (r.status != RedemptionStatus.Pending) revert RedemptionNotPending();
        r.status = RedemptionStatus.Settled;
        emit RedemptionSettled(redemptionId);
    }

    /// @notice Returns the tokens of a redemption whose payout failed. BRIDGE only, once, and only for what
    ///         was burned: the bridge cannot mint more than a holder gave up this way.
    /// @param redemptionId Id from {redeem}.
    function reverseRedemption(bytes32 redemptionId) external nonReentrant {
        _requireBridge();
        Redemption storage r = redemptionOf[redemptionId];
        if (r.status != RedemptionStatus.Pending) revert RedemptionNotPending();
        r.status = RedemptionStatus.Reversed;
        _mint(r.holder, r.amount);
        emit RedemptionReversed(redemptionId, r.holder, r.amount);
    }

    /// @inheritdoc ERC20
    function decimals() public pure override returns (uint8) {
        return 2;
    }

    /// @dev Blocks transfers into registered pools. Mints (`from == 0`) are exempt; before the
    ///      registry is set no address is a pool.
    function _update(address from, address to, uint256 value) internal override {
        IPoolRegistry reg = registry;
        if (from != address(0) && address(reg) != address(0) && reg.isPool(to)) {
            revert TransferToPoolNotAllowed();
        }
        super._update(from, to, value);
    }

    function _requireBridge() private view returns (IPoolRegistry reg) {
        reg = registry;
        if (address(reg) == address(0)) revert RegistryNotSet();
        if (!reg.hasRole(Roles.BRIDGE, msg.sender)) revert NotBridge();
    }

    function _useRef(bytes32 ref) private {
        if (refUsed[ref]) revert RefAlreadyUsed();
        refUsed[ref] = true;
    }
}
