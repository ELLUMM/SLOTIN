// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {IERC4906} from "@openzeppelin/contracts/interfaces/IERC4906.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ERC2771Context} from "@openzeppelin/contracts/metatx/ERC2771Context.sol";
import {Context} from "@openzeppelin/contracts/utils/Context.sol";
import {Base64} from "@openzeppelin/contracts/utils/Base64.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";
import {IERC5192} from "./interfaces/IERC5192.sol";

/// @title CareerSBT
/// @notice One non-transferable career credential per worker wallet (DECISIONS.md §15.7). It records
///         what SlotIn's admin review certified: recognised months per work category, and the CID and
///         keccak256 hash of the encrypted credential JSON on IPFS. The JSON, the evidence PDF and any
///         personal data are never stored on-chain.
/// @dev    - ERC-721 + ERC-5192 (always locked) + ERC-4906. Transfers, approvals and burning are blocked.
///         - Issue and update need the worker's EIP-712 consent for exactly that content and version;
///           revocation does not, and it invalidates every consent signed before it (nonce increment).
///         - Revocation: the admin (revoke) or the credential's holder (revokeByHolder) — same checks and
///           effects (DECISIONS.md §16 E1). CredentialRevoked records the actor; reasons stay off-chain.
///         - update works on ACTIVE and REVOKED credentials (re-activation after a new review).
///         - The owner (SlotIn admin EOA, two-step transfer, no renounce) sends admin writes directly: calls
///           through the trusted ERC-2771 forwarder are refused for every owner function. Only
///           revokeByHolder may be relayed (gas sponsoring, §9-9); it identifies the holder with
///           _msgSender(). Hiring conditions are not enforced here (backend check).
///         - months: uint16 per work category 1..5, category c in bits 16*(c-1) .. 16*c-1.
contract CareerSBT is ERC721, IERC4906, IERC5192, EIP712, Ownable2Step, ERC2771Context {
    enum Status {
        NONE,
        ACTIVE,
        REVOKED
    }


    struct Credential {
        bytes32 jsonHash;
        uint80 months;
        uint32 version;
        uint40 issuedAt;
        uint40 updatedAt;
        Status status;
        string jsonCid;
    }

    /// @dev Fields of the Consent struct in type order (all static, so abi.encode lays them out in place).
    struct ConsentFields {
        address owner;
        uint256 tokenId;
        uint32 targetVersion;
        bytes32 jsonHash;
        bytes32 cidHash;
        uint80 months;
        bytes32 policyHash;
        uint256 nonce;
        uint256 deadline;
    }

    /// @notice EIP-712 type of the worker's consent to one issuance or update.
    bytes32 public constant CONSENT_TYPEHASH = keccak256(
        "Consent(address owner,uint256 tokenId,uint32 targetVersion,bytes32 jsonHash,bytes32 cidHash,uint80 months,bytes32 policyHash,uint256 nonce,uint256 deadline)"
    );
    uint256 public constant MAX_CID_LENGTH = 100;
    uint256 private constant CATEGORY_COUNT = 5;

    /// @notice keccak256 of the consent policy text the worker agrees to (fixed at deployment).
    bytes32 public immutable CONSENT_POLICY_HASH;

    uint256 private _lastTokenId;
    mapping(uint256 tokenId => Credential) private _credentials;
    /// @notice Token of a worker wallet (0 = none).
    mapping(address owner => uint256) public tokenOf;
    /// @notice Next consent nonce of a worker wallet.
    mapping(address owner => uint256) public consentNonce;

    event CredentialIssued(
        uint256 indexed tokenId, address indexed owner, uint32 version, bytes32 jsonHash, string jsonCid, uint80 months
    );
    event CredentialUpdated(
        uint256 indexed tokenId, uint32 version, bytes32 jsonHash, string jsonCid, uint80 months, bool reactivated
    );
    /// @param actor the admin (revoke) or the holder (revokeByHolder; the request signer when relayed)
    event CredentialRevoked(uint256 indexed tokenId, uint32 version, address indexed actor);

    error ZeroAddress();
    error ZeroPolicyHash();
    error AlreadyIssued(address owner, uint256 tokenId);
    error NonexistentCredential(uint256 tokenId);
    error StaleVersion(uint32 expected, uint32 current);
    error NotActive(uint256 tokenId);
    error SameCredential();
    error InvalidContent();
    error ConsentExpired(uint256 deadline);
    error InvalidConsentSignature();
    error SoulboundTransferBlocked();
    error ApprovalDisabled();
    error RenounceDisabled();
    error NotCredentialHolder(uint256 tokenId, address account);
    error ForwardedCallNotAllowed();

    /// @param trustedForwarder_ the ERC-2771 forwarder of SlotIn's gas sponsoring (same as JobEscrow's). Immutable.
    constructor(address initialOwner, bytes32 consentPolicyHash, address trustedForwarder_)
        ERC721("SlotIn CareerSBT", "SLOTCAREER")
        EIP712("SlotIn CareerSBT", "1")
        Ownable(initialOwner)
        ERC2771Context(trustedForwarder_)
    {
        if (consentPolicyHash == bytes32(0)) revert ZeroPolicyHash();
        if (trustedForwarder_ == address(0)) revert ZeroAddress();
        CONSENT_POLICY_HASH = consentPolicyHash;
    }

    // ---------------------------------------------------------------- admin writes

    /// @notice First issuance to a worker wallet that has no token (version 1, ACTIVE).
    function issue(
        address owner,
        bytes32 jsonHash,
        string calldata jsonCid,
        uint80 months,
        uint256 deadline,
        bytes calldata signature
    ) external onlyOwner returns (uint256 tokenId) {
        if (owner == address(0)) revert ZeroAddress();
        uint256 existing = tokenOf[owner];
        if (existing != 0) revert AlreadyIssued(owner, existing);
        _checkContent(jsonHash, jsonCid, months);
        _useConsent(_fields(owner, 0, 1, jsonHash, jsonCid, months, deadline), signature);

        tokenId = ++_lastTokenId;
        tokenOf[owner] = tokenId;
        Credential storage c = _credentials[tokenId];
        c.jsonHash = jsonHash;
        c.months = months;
        c.version = 1;
        c.issuedAt = uint40(block.timestamp);
        c.updatedAt = uint40(block.timestamp);
        c.status = Status.ACTIVE;
        c.jsonCid = jsonCid;
        _mint(owner, tokenId);

        emit Locked(tokenId);
        emit CredentialIssued(tokenId, owner, 1, jsonHash, jsonCid, months);
    }

    /// @notice New version after a full re-review; also re-activates a REVOKED credential.
    function update(
        uint256 tokenId,
        uint32 expectedVersion,
        bytes32 jsonHash,
        string calldata jsonCid,
        uint80 months,
        uint256 deadline,
        bytes calldata signature
    ) external onlyOwner {
        Credential storage c = _existing(tokenId);
        if (c.version != expectedVersion) revert StaleVersion(expectedVersion, c.version);
        if (jsonHash == c.jsonHash) revert SameCredential();
        _checkContent(jsonHash, jsonCid, months);
        uint32 version = expectedVersion + 1;
        _useConsent(_fields(_ownerOf(tokenId), tokenId, version, jsonHash, jsonCid, months, deadline), signature);

        bool reactivated = c.status == Status.REVOKED;
        c.jsonHash = jsonHash;
        c.months = months;
        c.version = version;
        c.updatedAt = uint40(block.timestamp);
        c.status = Status.ACTIVE;
        c.jsonCid = jsonCid;

        emit CredentialUpdated(tokenId, version, jsonHash, jsonCid, months, reactivated);
        emit MetadataUpdate(tokenId);
    }

    /// @notice Admin revocation of an ACTIVE credential (no worker consent). Consents signed before are
    ///         invalidated. The reason is not recorded on-chain: SlotIn keeps the reason code and details
    ///         off-chain, readable only by its admins and the credential's holder (DECISIONS.md §15.14).
    function revoke(uint256 tokenId, uint32 expectedVersion) external onlyOwner {
        _revoke(tokenId, expectedVersion, msg.sender);
    }

    // ---------------------------------------------------------------- holder write

    /// @notice The holder gives up their own ACTIVE credential (no admin approval). Same effects as revoke.
    ///         May be relayed through the trusted forwarder: the holder is _msgSender().
    function revokeByHolder(uint256 tokenId, uint32 expectedVersion) external {
        address holder = _msgSender();
        _existing(tokenId);
        if (_ownerOf(tokenId) != holder) revert NotCredentialHolder(tokenId, holder);
        _revoke(tokenId, expectedVersion, holder);
    }

    /// @dev Revoking needs an owner; renouncing would freeze every credential.
    function renounceOwnership() public view override onlyOwner {
        revert RenounceDisabled();
    }

    /// @dev Ownership is accepted by a direct call only (like every owner function).
    function acceptOwnership() public override {
        if (isTrustedForwarder(msg.sender)) revert ForwardedCallNotAllowed();
        super.acceptOwnership();
    }

    // ---------------------------------------------------------------- views

    function credentialOf(uint256 tokenId) external view returns (Credential memory) {
        return _existing(tokenId);
    }

    /// @notice Recognised months per work category (index 0 = category 1).
    function monthsOf(uint256 tokenId) external view returns (uint16[5] memory m) {
        uint80 packed = _existing(tokenId).months;
        for (uint256 i = 0; i < CATEGORY_COUNT; i++) {
            m[i] = uint16(packed >> (16 * i));
        }
    }

    /// @notice EIP-712 digest the worker signs (for backend and frontend cross-checks).
    function consentDigest(
        address owner,
        uint256 tokenId,
        uint32 targetVersion,
        bytes32 jsonHash,
        string calldata jsonCid,
        uint80 months,
        uint256 nonce,
        uint256 deadline
    ) external view returns (bytes32) {
        ConsentFields memory f = _fields(owner, tokenId, targetVersion, jsonHash, jsonCid, months, deadline);
        f.nonce = nonce;
        return _digest(f);
    }

    /// @inheritdoc IERC5192
    function locked(uint256 tokenId) external view returns (bool) {
        _requireOwned(tokenId);
        return true;
    }

    /// @notice Minimal on-chain metadata (no image, no career details).
    function tokenURI(uint256 tokenId) public view override returns (string memory) {
        Credential storage c = _existing(tokenId);
        string memory json = string.concat(
            '{"name":"SlotIn CareerSBT #',
            Strings.toString(tokenId),
            '","description":"Non-transferable career credential issued by SlotIn after admin review. Details are in the encrypted credential file.","attributes":[{"trait_type":"status","value":"',
            c.status == Status.ACTIVE ? "ACTIVE" : "REVOKED",
            '"},{"trait_type":"version","value":',
            Strings.toString(c.version),
            '},{"trait_type":"soulbound","value":"true"}]}'
        );
        return string.concat("data:application/json;base64,", Base64.encode(bytes(json)));
    }

    function supportsInterface(bytes4 interfaceId) public view override(ERC721, IERC165) returns (bool) {
        return interfaceId == type(IERC5192).interfaceId || interfaceId == bytes4(0x49064906)
            || super.supportsInterface(interfaceId);
    }

    // ---------------------------------------------------------------- soulbound

    function approve(address, uint256) public pure override(ERC721, IERC721) {
        revert ApprovalDisabled();
    }

    function setApprovalForAll(address, bool) public pure override(ERC721, IERC721) {
        revert ApprovalDisabled();
    }

    /// @dev Only minting (from == 0) is allowed: no transfer and no burn.
    function _update(address to, uint256 tokenId, address auth) internal override returns (address) {
        address from = _ownerOf(tokenId);
        if (from != address(0)) revert SoulboundTransferBlocked();
        return super._update(to, tokenId, auth);
    }

    // ---------------------------------------------------------------- internal

    /// @dev Owner functions are direct calls only: a request relayed by the forwarder is refused even when
    ///      the admin signed it.
    function _checkOwner() internal view override {
        if (isTrustedForwarder(msg.sender)) revert ForwardedCallNotAllowed();
        super._checkOwner();
    }

    /// @dev Common revocation (admin or holder): ACTIVE + version CAS, version + 1, REVOKED, consent nonce + 1.
    function _revoke(uint256 tokenId, uint32 expectedVersion, address actor) private {
        Credential storage c = _existing(tokenId);
        if (c.status != Status.ACTIVE) revert NotActive(tokenId);
        if (c.version != expectedVersion) revert StaleVersion(expectedVersion, c.version);
        uint32 version = expectedVersion + 1;
        c.version = version;
        c.updatedAt = uint40(block.timestamp);
        c.status = Status.REVOKED;
        unchecked {
            consentNonce[_ownerOf(tokenId)]++;
        }
        emit CredentialRevoked(tokenId, version, actor);
        emit MetadataUpdate(tokenId);
    }

    // Context resolution: ERC721 / Ownable and ERC2771Context all derive from Context; use the ERC-2771
    // versions (only revokeByHolder reads _msgSender() for authorisation; owner functions are direct-only).

    function _msgSender() internal view override(Context, ERC2771Context) returns (address) {
        return ERC2771Context._msgSender();
    }

    function _msgData() internal view override(Context, ERC2771Context) returns (bytes calldata) {
        return ERC2771Context._msgData();
    }

    function _contextSuffixLength() internal view override(Context, ERC2771Context) returns (uint256) {
        return ERC2771Context._contextSuffixLength();
    }

    function _existing(uint256 tokenId) private view returns (Credential storage c) {
        c = _credentials[tokenId];
        if (c.status == Status.NONE) revert NonexistentCredential(tokenId);
    }

    function _checkContent(bytes32 jsonHash, string calldata jsonCid, uint80 months) private pure {
        uint256 cidLength = bytes(jsonCid).length;
        if (jsonHash == bytes32(0) || cidLength == 0 || cidLength > MAX_CID_LENGTH || months == 0) {
            revert InvalidContent();
        }
    }

    function _fields(
        address owner,
        uint256 tokenId,
        uint32 targetVersion,
        bytes32 jsonHash,
        string calldata jsonCid,
        uint80 months,
        uint256 deadline
    ) private view returns (ConsentFields memory) {
        return ConsentFields(
            owner, tokenId, targetVersion, jsonHash, keccak256(bytes(jsonCid)), months, CONSENT_POLICY_HASH, 0, deadline
        );
    }

    function _digest(ConsentFields memory f) private view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(CONSENT_TYPEHASH, f)));
    }

    /// @dev Checks the deadline and the owner's signature over the consent at the owner's current nonce,
    ///      then consumes the nonce.
    function _useConsent(ConsentFields memory f, bytes calldata signature) private {
        if (block.timestamp > f.deadline) revert ConsentExpired(f.deadline);
        f.nonce = consentNonce[f.owner];
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecoverCalldata(_digest(f), signature);
        if (err != ECDSA.RecoverError.NoError || signer != f.owner) revert InvalidConsentSignature();
        consentNonce[f.owner] = f.nonce + 1;
    }
}
