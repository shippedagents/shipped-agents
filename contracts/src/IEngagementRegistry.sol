// SPDX-License-Identifier: CC0-1.0
pragma solidity ^0.8.24;

/// @title Engagement Registry for ERC-8004 agents
/// @notice Records who runs an agent, which clients it works for and when, and where to find
///         evidence about the runtime that holds its wallet key.
interface IEngagementRegistry {
    struct Engagement {
        uint256 agentId;
        address client;
        address provider;
        uint64 start;
        uint64 end; // 0 while open-ended
        uint64 openedAt;
        bytes32 termsHash;
    }

    event ProviderSet(uint256 indexed agentId, address indexed provider, address indexed owner);
    event ProviderUnset(uint256 indexed agentId, address indexed provider, address indexed unsetBy);

    event EngagementOpened(
        uint256 indexed engagementId,
        uint256 indexed agentId,
        address indexed client,
        address provider,
        uint64 start,
        uint64 end,
        string termsURI,
        bytes32 termsHash
    );
    event EngagementEnded(uint256 indexed engagementId, uint256 indexed agentId, address indexed endedBy, uint64 end);

    event RuntimeSet(
        uint256 indexed agentId,
        address indexed provider,
        string evidenceType,
        bytes32 measurement,
        string evidenceURI,
        bytes32 evidenceHash,
        bytes32 binding
    );

    error NotAuthorized();
    error ZeroAddress();
    error NoProvider();
    error InvalidSignature();
    error SignatureExpired();
    error NonceUsed();
    error InvalidTerm();
    error UnknownEngagement();
    error AlreadyEnded();

    function getIdentityRegistry() external view returns (address identityRegistry);

    // Provider

    function setProvider(uint256 agentId, address provider, uint256 nonce, uint256 deadline, bytes calldata signature)
        external;

    function unsetProvider(uint256 agentId) external;

    function providerOf(uint256 agentId) external view returns (address provider);

    // Engagements

    function openEngagement(
        uint256 agentId,
        address client,
        uint64 start,
        uint64 end,
        string calldata termsURI,
        bytes32 termsHash,
        uint256 nonce,
        uint256 deadline,
        bytes calldata clientSignature
    ) external returns (uint256 engagementId);

    function endEngagement(uint256 engagementId) external;

    function getEngagement(uint256 engagementId) external view returns (Engagement memory);

    function getAgentEngagements(uint256 agentId) external view returns (uint256[] memory engagementIds);

    function getClientEngagements(address client) external view returns (uint256[] memory engagementIds);

    function isEngaged(uint256 agentId, address client, uint64 timestamp) external view returns (bool);

    // Runtime evidence

    function bindingOf(uint256 agentId) external view returns (bytes32 binding);

    function setRuntime(
        uint256 agentId,
        string calldata evidenceType,
        bytes32 measurement,
        string calldata evidenceURI,
        bytes32 evidenceHash
    ) external;

    function runtimeOf(uint256 agentId)
        external
        view
        returns (string memory evidenceType, bytes32 measurement, bytes32 evidenceHash, bytes32 binding, uint64 setAt);

    // Signatures

    function DOMAIN_SEPARATOR() external view returns (bytes32);

    function nonceUsed(address signer, uint256 nonce) external view returns (bool);
}
