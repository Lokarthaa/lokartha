// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Action, SignedApproval, SignerRole} from "../../src/types/LokarthaTypes.sol";

interface IVerifier {
    function verifyApprovals(
        Action action,
        bytes32 subject,
        bytes32 paramsHash,
        SignedApproval[] calldata approvals,
        SignerRole[] calldata required
    ) external;
}

/// @dev Smart-wallet test double for ERC-1271 with a configurable answer.
contract MockERC1271Wallet {
    /// @dev ERC-1271 magic value.
    bytes4 internal constant MAGIC = 0x1626ba7e;

    enum Mode {
        Valid,
        WrongValue,
        Revert,
        Reenter
    }

    Mode public mode;
    address public target;
    uint256 public reentries;

    error WalletRevert();

    function setMode(Mode newMode) external {
        mode = newMode;
    }

    function setTarget(address newTarget) external {
        target = newTarget;
    }

    /// @dev Deliberately not `view`: the Reenter mode writes state, which only succeeds when the
    ///      verifier calls this without STATICCALL.
    function isValidSignature(bytes32, bytes calldata) external returns (bytes4) {
        if (mode == Mode.Valid) return MAGIC;
        if (mode == Mode.WrongValue) return 0xffffffff;
        if (mode == Mode.Revert) revert WalletRevert();
        // Reenter: attempt state changes, which a staticcall must reject.
        ++reentries;
        IVerifier(target)
            .verifyApprovals(Action.StartReview, bytes32(0), bytes32(0), new SignedApproval[](0), new SignerRole[](0));
        return MAGIC;
    }
}
