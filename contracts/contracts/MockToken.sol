// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title MockToken (SlotIn Test Token)
/// @notice Standard ERC-20 test token for testnet demos only (no fee, no rebase, 18 decimals).
/// @dev The faucet is the only issuance path. There is no owner and no admin mint.
contract MockToken is ERC20 {
    /// @notice Fixed amount minted per faucet call: 1,000 SLOT.
    uint256 public constant FAUCET_AMOUNT = 1_000 * 10 ** 18;

    constructor() ERC20("SlotIn Test Token", "SLOT") {}

    /// @notice Mints FAUCET_AMOUNT to the caller. No cooldown or call limit.
    /// @dev Takes no recipient or amount argument, so callers can only mint the fixed amount to themselves.
    function faucet() external {
        _mint(msg.sender, FAUCET_AMOUNT);
    }
}
