// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice TEST ONLY. Not deployed. Acts as an employer or a worker of JobEscrow and, when it
///         receives tokens through HostileToken's transfer hook, tries once to re-enter JobEscrow
///         with a preset call. The outcome of the re-entry attempt is recorded for assertions.
contract ReentrancyAttacker {
    address public immutable escrow;
    IERC20 public immutable token;

    bytes public reentryCall;
    uint256 public hookCalls;
    bool public reentrySucceeded;
    bytes public reentryRevertData;

    constructor(address escrow_, IERC20 token_) {
        escrow = escrow_;
        token = token_;
    }

    function approveEscrow(uint256 amount) external {
        token.approve(escrow, amount);
    }

    /// @notice Calls JobEscrow as this contract (e.g. createJob, acceptHire, claimPayment). Bubbles reverts.
    function execute(bytes calldata data) external returns (bytes memory) {
        (bool ok, bytes memory ret) = escrow.call(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
        return ret;
    }

    /// @notice Sets the call to attempt from inside the token hook (empty = no attack).
    function setReentryCall(bytes calldata data) external {
        reentryCall = data;
    }

    /// @dev Called by HostileToken after tokens arrive. Single re-entry attempt.
    function onTokenTransfer() external {
        hookCalls++;
        bytes memory data = reentryCall;
        if (data.length == 0) return;
        delete reentryCall;

        (bool ok, bytes memory ret) = escrow.call(data);
        if (ok) {
            reentrySucceeded = true;
        } else {
            reentryRevertData = ret;
        }
    }
}
