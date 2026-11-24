// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IJobEscrow {
    function createJob(uint256 wage, uint64 workStart, uint64 workEnd) external returns (uint256);
    function cancelJob(uint256 jobId) external;
    function expireJob(uint256 jobId) external;
}

/// @notice TEST ONLY. Not deployed. Acts as an employer and tries to re-enter JobEscrow
///         when it receives a refund through HostileToken's transfer hook.
contract ReentrancyAttacker {
    enum Attack {
        NONE,
        CANCEL,
        EXPIRE
    }

    IJobEscrow public immutable escrow;
    IERC20 public immutable token;

    Attack public attack;
    uint256 public targetJobId;
    uint256 public hookCalls;
    bool public reentrySucceeded;
    bytes public reentryRevertData;

    constructor(IJobEscrow escrow_, IERC20 token_) {
        escrow = escrow_;
        token = token_;
    }

    function approveEscrow(uint256 amount) external {
        token.approve(address(escrow), amount);
    }

    function createJob(uint256 wage, uint64 workStart, uint64 workEnd) external returns (uint256) {
        return escrow.createJob(wage, workStart, workEnd);
    }

    function cancelJob(uint256 jobId) external {
        escrow.cancelJob(jobId);
    }

    function expireJob(uint256 jobId) external {
        escrow.expireJob(jobId);
    }

    function setAttack(Attack attack_, uint256 jobId) external {
        attack = attack_;
        targetJobId = jobId;
    }

    /// @dev Called by HostileToken after tokens arrive. Tries once to re-enter and records the result.
    function onTokenTransfer() external {
        hookCalls++;
        Attack current = attack;
        if (current == Attack.NONE) return;
        attack = Attack.NONE; // single attempt

        if (current == Attack.CANCEL) {
            try escrow.cancelJob(targetJobId) {
                reentrySucceeded = true;
            } catch (bytes memory reason) {
                reentryRevertData = reason;
            }
        } else {
            try escrow.expireJob(targetJobId) {
                reentrySucceeded = true;
            } catch (bytes memory reason) {
                reentryRevertData = reason;
            }
        }
    }
}
