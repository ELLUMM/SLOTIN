// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC2771Context} from "@openzeppelin/contracts/metatx/ERC2771Context.sol";
import {Context} from "@openzeppelin/contracts/utils/Context.sol";

/// @title MockToken (SlotIn Test Token)
/// @notice Standard ERC-20 test token for testnet demos only (no fee, no rebase, 18 decimals).
/// @dev The faucet is the only issuance path. There is no owner and no admin mint.
///      Gas sponsoring (ERC-2771): the caller is _msgSender(), i.e. the signer of a request relayed by
///      the trusted forwarder fixed at deployment, or msg.sender for direct calls. OpenZeppelin ERC20
///      already identifies owners and spenders with _msgSender(), so approve / transfer / transferFrom
///      and faucet all act for the real requester, never for the relayer or the forwarder.
contract MockToken is ERC20, ERC2771Context {
    /// @notice Fixed amount minted per faucet call: 1,000 SLOT.
    uint256 public constant FAUCET_AMOUNT = 1_000 * 10 ** 18;

    error ZeroAddress();

    /// @param trustedForwarder_ The ERC-2771 forwarder trusted to relay signed requests. Immutable.
    constructor(address trustedForwarder_) ERC20("SlotIn Test Token", "SLOT") ERC2771Context(trustedForwarder_) {
        if (trustedForwarder_ == address(0)) revert ZeroAddress();
    }

    /// @notice Mints FAUCET_AMOUNT to the caller (the request signer when relayed). No cooldown or call limit.
    /// @dev Takes no recipient or amount argument, so callers can only mint the fixed amount to themselves.
    function faucet() external {
        _mint(_msgSender(), FAUCET_AMOUNT);
    }

    // Context resolution: ERC20 and ERC2771Context both derive from Context; use the ERC-2771 versions.

    function _msgSender() internal view override(Context, ERC2771Context) returns (address) {
        return ERC2771Context._msgSender();
    }

    function _msgData() internal view override(Context, ERC2771Context) returns (bytes calldata) {
        return ERC2771Context._msgData();
    }

    function _contextSuffixLength() internal view override(Context, ERC2771Context) returns (uint256) {
        return ERC2771Context._contextSuffixLength();
    }
}
