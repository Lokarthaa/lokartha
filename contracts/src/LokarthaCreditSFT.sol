// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {IERC3525} from "./interfaces/IERC3525.sol";

/// @notice What the share ledger (the invoice book) must do around a move, so what a token is owed is paid
///         to the right holder before ownership or value changes.
interface IShareLedger {
    /// @notice Called before a whole token changes owner. The ledger pays out what the token is owed.
    function beforeTokenMove(uint256 tokenId) external;
    /// @notice Called before value moves between two tokens. The ledger pays out what both are owed.
    function beforeValueMove(uint256 fromTokenId, uint256 toTokenId) external;
    /// @notice Called after value moved. The ledger starts both tokens' accounts again at their new value.
    function afterValueMove(uint256 fromTokenId, uint256 toTokenId) external;
}

/// @title LokarthaCreditSFT
/// @notice ERC-3525 claim on a financed invoice (PRD 3.3): one slot per invoice, and a token's value is the
///         part of the advance one lender put in. Value can be split off and merged, so a lender can sell or
///         hand over part of a share. Only the invoice book creates and destroys value, so the value of a
///         slot always adds up to the invoice's advance.
/// @dev The book is wired once after deployment ({initialize}). Token ids start at 1.
contract LokarthaCreditSFT is ERC721, IERC3525 {
    /// @notice Address that deploys this contract and wires the book, once.
    address public immutable deployer;
    /// @notice The invoice book: the only minter and burner, and the share ledger.
    address public book;

    uint256 private _nextId = 1;
    mapping(uint256 tokenId => uint256) private _value;
    mapping(uint256 tokenId => uint256) private _slot;
    mapping(uint256 tokenId => mapping(address operator => uint256)) private _allowance;

    /// @notice The caller is not the deployer.
    error NotDeployer();
    /// @notice The book was already set.
    error AlreadyInitialized();
    /// @notice The caller is not the book.
    error NotBook();
    /// @notice A zero address was given.
    error ZeroAddress();
    /// @notice The two tokens are in different slots.
    error SlotMismatch();
    /// @notice The token holds less value than asked.
    error InsufficientValue();
    /// @notice The caller may not move this token's value, or not that much.
    error NotApproved();
    /// @notice A token cannot move value to itself.
    error SameToken();

    /// @param deployer_ Address allowed to call {initialize}.
    constructor(address deployer_) ERC721("Lokartha Credit", "LKRC") {
        if (deployer_ == address(0)) revert ZeroAddress();
        deployer = deployer_;
    }

    /// @notice Wires the invoice book. Callable once, by the deployer.
    /// @param book_ The invoice book.
    function initialize(address book_) external {
        if (msg.sender != deployer) revert NotDeployer();
        if (book != address(0)) revert AlreadyInitialized();
        if (book_ == address(0)) revert ZeroAddress();
        // forge-lint: disable-next-line(missing-events-access-control)
        book = book_;
    }

    modifier onlyBook() {
        if (msg.sender != book) revert NotBook();
        _;
    }

    // ------------------------------------------------------------------ the book's calls

    /// @notice Creates a token holding `value_` in `slot_`. Book only.
    /// @param to Holder.
    /// @param slot_ The invoice.
    /// @param value_ The share.
    /// @return tokenId The new token.
    function mint(address to, uint256 slot_, uint256 value_) external onlyBook returns (uint256 tokenId) {
        tokenId = _nextId++;
        _slot[tokenId] = slot_;
        _value[tokenId] = value_;
        emit SlotChanged(tokenId, 0, slot_);
        emit TransferValue(0, tokenId, value_);
        // forge-lint: disable-next-line(unsafe-oz-erc721-mint)
        _mint(to, tokenId);
    }

    /// @notice Destroys a token and its value, for a refund. Book only.
    /// @param tokenId Token to destroy.
    function burn(uint256 tokenId) external onlyBook {
        uint256 value_ = _value[tokenId];
        _value[tokenId] = 0;
        _burn(tokenId);
        // The book is the only external call here and it is trusted (wired once by the deployer).
        // forge-lint: disable-next-line(reentrancy-events)
        emit TransferValue(tokenId, 0, value_);
    }

    // ------------------------------------------------------------------ ERC-3525

    /// @inheritdoc IERC3525
    function valueDecimals() external pure returns (uint8) {
        return 2;
    }

    /// @inheritdoc IERC3525
    function balanceOf(uint256 tokenId) external view returns (uint256) {
        _requireOwned(tokenId);
        return _value[tokenId];
    }

    /// @inheritdoc IERC3525
    function slotOf(uint256 tokenId) external view returns (uint256) {
        _requireOwned(tokenId);
        return _slot[tokenId];
    }

    /// @inheritdoc IERC3525
    function approve(uint256 tokenId, address operator, uint256 value_) external {
        address owner = _requireOwned(tokenId);
        if (operator == owner) revert NotApproved();
        if (!_isAuthorized(owner, msg.sender, tokenId)) revert NotApproved();
        _allowance[tokenId][operator] = value_;
        emit ApprovalValue(tokenId, operator, value_);
    }

    /// @inheritdoc IERC3525
    function allowance(uint256 tokenId, address operator) external view returns (uint256) {
        _requireOwned(tokenId);
        return _allowance[tokenId][operator];
    }

    /// @inheritdoc IERC3525
    function transferFrom(uint256 fromTokenId, uint256 toTokenId, uint256 value_) external {
        _spend(fromTokenId, value_);
        _requireOwned(toTokenId);
        _moveValue(fromTokenId, toTokenId, value_);
    }

    /// @inheritdoc IERC3525
    function transferFrom(uint256 fromTokenId, address to, uint256 value_) external returns (uint256 newTokenId) {
        _spend(fromTokenId, value_);
        newTokenId = _nextId++;
        _slot[newTokenId] = _slot[fromTokenId];
        emit SlotChanged(newTokenId, 0, _slot[newTokenId]);
        // forge-lint: disable-next-line(unsafe-oz-erc721-mint)
        _mint(to, newTokenId);
        _moveValue(fromTokenId, newTokenId, value_);
    }

    /// @inheritdoc ERC721
    function supportsInterface(bytes4 interfaceId) public view override(ERC721) returns (bool) {
        return
            interfaceId == type(IERC3525).interfaceId || interfaceId == 0xd5358140
                || super.supportsInterface(interfaceId);
    }

    // ------------------------------------------------------------------ internal

    /// @dev The token's owner or an approved operator moves value freely; anyone else needs a value allowance.
    function _spend(uint256 fromTokenId, uint256 value_) private {
        address owner = _requireOwned(fromTokenId);
        if (_isAuthorized(owner, msg.sender, fromTokenId)) return;
        uint256 allowed = _allowance[fromTokenId][msg.sender];
        if (allowed < value_) revert NotApproved();
        // An unlimited allowance is not used up.
        if (allowed != type(uint256).max) {
            _allowance[fromTokenId][msg.sender] = allowed - value_;
            emit ApprovalValue(fromTokenId, msg.sender, allowed - value_);
        }
    }

    function _moveValue(uint256 fromTokenId, uint256 toTokenId, uint256 value_) private {
        if (fromTokenId == toTokenId) revert SameToken();
        if (_slot[fromTokenId] != _slot[toTokenId]) revert SlotMismatch();
        if (_value[fromTokenId] < value_) revert InsufficientValue();

        // The book is trusted (wired once by the deployer): it pays out what both tokens are owed first.
        // slither-disable-start reentrancy-no-eth
        // forge-lint: disable-next-line(reentrancy-no-eth)
        IShareLedger(book).beforeValueMove(fromTokenId, toTokenId);
        _value[fromTokenId] -= value_;
        _value[toTokenId] += value_;
        // slither-disable-end reentrancy-no-eth
        IShareLedger(book).afterValueMove(fromTokenId, toTokenId);
        // forge-lint: disable-next-line(reentrancy-events)
        emit TransferValue(fromTokenId, toTokenId, value_);
    }

    /// @dev Pays out what a token is owed to its old owner before the token changes hands.
    function _update(address to, uint256 tokenId, address auth) internal override returns (address) {
        if (_ownerOf(tokenId) != address(0) && to != address(0) && book != address(0)) {
            IShareLedger(book).beforeTokenMove(tokenId);
        }
        return super._update(to, tokenId, auth);
    }
}
