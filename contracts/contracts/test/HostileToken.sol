// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

interface ITokenReceiverHook {
    function onTokenTransfer() external;
}

/// @notice TEST ONLY. Not deployed. Misbehaving ERC-20 used to test JobEscrow defenses.
/// @dev Two optional behaviours:
///      - fee mode: burns a percentage of every transfer (fee-on-transfer token)
///      - hook mode: after a transfer to a contract, calls its onTokenTransfer() (reentrancy vector)
contract HostileToken is ERC20 {
    uint256 public feeBps;
    bool public hookEnabled;

    constructor() ERC20("Hostile Test Token", "HOSTILE") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function setFeeBps(uint256 bps) external {
        require(bps <= 10_000, "fee too high");
        feeBps = bps;
    }

    function setHookEnabled(bool enabled) external {
        hookEnabled = enabled;
    }

    function _update(address from, address to, uint256 value) internal override {
        if (feeBps > 0 && from != address(0) && to != address(0)) {
            uint256 fee = (value * feeBps) / 10_000;
            super._update(from, address(0), fee);
            value -= fee;
        }
        super._update(from, to, value);

        if (hookEnabled && from != address(0) && to.code.length > 0) {
            ITokenReceiverHook(to).onTokenTransfer();
        }
    }
}
