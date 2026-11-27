// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title ERC-5192: Minimal Soulbound NFTs
/// @dev https://eips.ethereum.org/EIPS/eip-5192 (interface id 0xb45a3c0e). Not shipped by OpenZeppelin 5.6.1.
interface IERC5192 {
    /// @notice Emitted when the locking status is changed to locked.
    event Locked(uint256 tokenId);

    /// @notice Emitted when the locking status is changed to unlocked.
    event Unlocked(uint256 tokenId);

    /// @notice Returns the locking status of a Soulbound Token. Throws for an invalid token.
    function locked(uint256 tokenId) external view returns (bool);
}
