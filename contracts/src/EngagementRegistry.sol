// SPDX-License-Identifier: CC0-1.0
pragma solidity ^0.8.24;

import {IEngagementRegistry} from "./IEngagementRegistry.sol";

/// @dev The parts of an ERC-8004 Identity Registry this registry reads.
interface IIdentityRegistry {
    function ownerOf(uint256 agentId) external view returns (address);
    function getApproved(uint256 agentId) external view returns (address);
    function isApprovedForAll(address owner, address operator) external view returns (bool);
    function getAgentWallet(uint256 agentId) external view returns (address);
}

interface IERC1271 {
    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4);
}

/// @title Reference implementation of the Engagement Registry
/// @notice One per chain, bound to one ERC-8004 Identity Registry. It holds no funds and has no owner.
contract EngagementRegistry is IEngagementRegistry {
    bytes32 public constant PROVIDER_TYPEHASH =
        keccak256("Provider(uint256 agentId,address provider,address owner,uint256 nonce,uint256 deadline)");

    bytes32 public constant ENGAGEMENT_TYPEHASH = keccak256(
        "Engagement(uint256 agentId,address client,address provider,uint64 start,uint64 end,bytes32 termsHash,uint256 nonce,uint256 deadline)"
    );

    bytes32 private constant _DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");

    // secp256k1 group order / 2: signatures with a larger s are rejected.
    uint256 private constant _HALF_ORDER = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    struct ProviderRecord {
        address provider;
        address owner; // the agent's owner when the record was written
    }

    struct RuntimeRecord {
        string evidenceType;
        bytes32 measurement;
        bytes32 evidenceHash;
        bytes32 binding;
        uint64 setAt;
        address provider;
    }

    IIdentityRegistry private immutable _identity;

    mapping(uint256 agentId => ProviderRecord) private _providers;
    mapping(uint256 agentId => RuntimeRecord) private _runtimes;
    mapping(uint256 engagementId => Engagement) private _engagements;
    mapping(uint256 agentId => uint256[]) private _agentEngagements;
    mapping(address client => uint256[]) private _clientEngagements;
    mapping(address signer => mapping(uint256 nonce => bool)) private _nonceUsed;
    uint256 private _engagementCount;

    constructor(address identityRegistry_) {
        if (identityRegistry_ == address(0)) revert ZeroAddress();
        _identity = IIdentityRegistry(identityRegistry_);
    }

    function getIdentityRegistry() external view returns (address) {
        return address(_identity);
    }

    function setProvider(uint256 agentId, address provider, uint256 nonce, uint256 deadline, bytes calldata signature)
        external
    {
        if (provider == address(0)) revert ZeroAddress();
        address owner = _identity.ownerOf(agentId);
        if (!_isOwnerOrApproved(owner, agentId, msg.sender)) revert NotAuthorized();

        if (provider != msg.sender) {
            bytes32 structHash = keccak256(abi.encode(PROVIDER_TYPEHASH, agentId, provider, owner, nonce, deadline));
            _consume(provider, nonce, deadline, structHash, signature);
        }

        _providers[agentId] = ProviderRecord({provider: provider, owner: owner});
        // Evidence describes the runtime of the provider that recorded it, so naming a provider retires it.
        delete _runtimes[agentId];
        emit ProviderSet(agentId, provider, owner);
    }

    function unsetProvider(uint256 agentId) external {
        address provider = _providers[agentId].provider;
        if (provider == address(0)) revert NoProvider();
        if (msg.sender != provider && !_isOwnerOrApproved(_identity.ownerOf(agentId), agentId, msg.sender)) {
            revert NotAuthorized();
        }
        delete _providers[agentId];
        emit ProviderUnset(agentId, provider, msg.sender);
    }

    function providerOf(uint256 agentId) public view returns (address) {
        ProviderRecord storage record = _providers[agentId];
        if (record.provider == address(0)) return address(0);
        // While another owner holds the agent the record is suspended; it applies again if the stored owner returns.
        if (_identity.ownerOf(agentId) != record.owner) return address(0);
        return record.provider;
    }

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
    ) external returns (uint256 engagementId) {
        if (client == address(0)) revert ZeroAddress();
        address provider = providerOf(agentId);
        if (provider == address(0)) revert NoProvider();
        if (msg.sender != provider) revert NotAuthorized();

        if (client != msg.sender) {
            // The client signs the values as passed, so a start of 0 is signed as 0.
            bytes32 structHash = _engagementHash(agentId, client, provider, start, end, termsHash, nonce, deadline);
            _consume(client, nonce, deadline, structHash, clientSignature);
        }

        return _open(agentId, client, provider, start, end, termsURI, termsHash);
    }

    function _engagementHash(
        uint256 agentId,
        address client,
        address provider,
        uint64 start,
        uint64 end,
        bytes32 termsHash,
        uint256 nonce,
        uint256 deadline
    ) private pure returns (bytes32) {
        return keccak256(
            abi.encode(ENGAGEMENT_TYPEHASH, agentId, client, provider, start, end, termsHash, nonce, deadline)
        );
    }

    function _open(
        uint256 agentId,
        address client,
        address provider,
        uint64 start,
        uint64 end,
        string calldata termsURI,
        bytes32 termsHash
    ) private returns (uint256 engagementId) {
        uint64 from = start == 0 ? uint64(block.timestamp) : start;
        if (from < block.timestamp) revert InvalidTerm();
        if (end != 0 && end <= from) revert InvalidTerm();

        engagementId = ++_engagementCount;
        _engagements[engagementId] = Engagement({
            agentId: agentId,
            client: client,
            provider: provider,
            start: from,
            end: end,
            openedAt: uint64(block.timestamp),
            termsHash: termsHash
        });
        _agentEngagements[agentId].push(engagementId);
        _clientEngagements[client].push(engagementId);

        emit EngagementOpened(engagementId, agentId, client, provider, from, end, termsURI, termsHash);
    }

    function endEngagement(uint256 engagementId) external {
        Engagement storage engagement = _engagements[engagementId];
        if (engagement.client == address(0)) revert UnknownEngagement();

        uint256 agentId = engagement.agentId;
        if (
            msg.sender != engagement.client && msg.sender != engagement.provider && msg.sender != providerOf(agentId)
                && !_isOwnerOrApproved(_identity.ownerOf(agentId), agentId, msg.sender)
        ) revert NotAuthorized();

        uint64 nowTime = uint64(block.timestamp);
        // An end equal to the start can only have been written here, by an early end before the start.
        if (engagement.end != 0 && (engagement.end <= nowTime || engagement.end == engagement.start)) {
            revert AlreadyEnded();
        }

        // Ending before the start leaves a record that was never active.
        uint64 end = nowTime > engagement.start ? nowTime : engagement.start;
        engagement.end = end;
        emit EngagementEnded(engagementId, agentId, msg.sender, end);
    }

    function getEngagement(uint256 engagementId) external view returns (Engagement memory) {
        Engagement memory engagement = _engagements[engagementId];
        if (engagement.client == address(0)) revert UnknownEngagement();
        return engagement;
    }

    function getAgentEngagements(uint256 agentId) external view returns (uint256[] memory) {
        return _agentEngagements[agentId];
    }

    function getClientEngagements(address client) external view returns (uint256[] memory) {
        return _clientEngagements[client];
    }

    function isEngaged(uint256 agentId, address client, uint64 timestamp) external view returns (bool) {
        uint256[] storage ids = _agentEngagements[agentId];
        for (uint256 i = 0; i < ids.length; i++) {
            Engagement storage engagement = _engagements[ids[i]];
            if (
                engagement.client == client && engagement.start <= timestamp
                    && (engagement.end == 0 || timestamp < engagement.end)
            ) return true;
        }
        return false;
    }

    function bindingOf(uint256 agentId) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(_identity), agentId, _identity.getAgentWallet(agentId)));
    }

    function setRuntime(
        uint256 agentId,
        string calldata evidenceType,
        bytes32 measurement,
        string calldata evidenceURI,
        bytes32 evidenceHash
    ) external {
        address provider = providerOf(agentId);
        if (provider == address(0)) revert NoProvider();
        if (msg.sender != provider) revert NotAuthorized();
        // Evidence is bound to the agent's wallet, so there has to be one.
        if (_identity.getAgentWallet(agentId) == address(0)) revert ZeroAddress();

        bytes32 binding = bindingOf(agentId);
        _runtimes[agentId] = RuntimeRecord({
            evidenceType: evidenceType,
            measurement: measurement,
            evidenceHash: evidenceHash,
            binding: binding,
            setAt: uint64(block.timestamp),
            provider: provider
        });
        emit RuntimeSet(agentId, provider, evidenceType, measurement, evidenceURI, evidenceHash, binding);
    }

    function runtimeOf(uint256 agentId)
        external
        view
        returns (string memory evidenceType, bytes32 measurement, bytes32 evidenceHash, bytes32 binding, uint64 setAt)
    {
        RuntimeRecord storage record = _runtimes[agentId];
        // Void while the agent has no current provider or its wallet differs from the one the evidence is bound to.
        if (record.setAt == 0 || record.provider != providerOf(agentId) || record.binding != bindingOf(agentId)) {
            return ("", bytes32(0), bytes32(0), bytes32(0), 0);
        }
        return (record.evidenceType, record.measurement, record.evidenceHash, record.binding, record.setAt);
    }

    function DOMAIN_SEPARATOR() public view returns (bytes32) {
        return keccak256(
            abi.encode(_DOMAIN_TYPEHASH, keccak256("EngagementRegistry"), keccak256("1"), block.chainid, address(this))
        );
    }

    function nonceUsed(address signer, uint256 nonce) external view returns (bool) {
        return _nonceUsed[signer][nonce];
    }

    function _consume(address signer, uint256 nonce, uint256 deadline, bytes32 structHash, bytes calldata signature)
        private
    {
        if (block.timestamp > deadline) revert SignatureExpired();
        if (_nonceUsed[signer][nonce]) revert NonceUsed();
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), structHash));
        if (!_isValidSignature(signer, digest, signature)) revert InvalidSignature();
        _nonceUsed[signer][nonce] = true;
    }

    function _isValidSignature(address signer, bytes32 digest, bytes calldata signature) private view returns (bool) {
        if (signature.length == 65) {
            bytes32 r = bytes32(signature[0:32]);
            bytes32 s = bytes32(signature[32:64]);
            uint8 v = uint8(signature[64]);
            if (uint256(s) <= _HALF_ORDER && (v == 27 || v == 28)) {
                address recovered = ecrecover(digest, v, r, s);
                if (recovered != address(0) && recovered == signer) return true;
            }
        }
        if (signer.code.length == 0) return false;
        (bool ok, bytes memory result) =
            signer.staticcall(abi.encodeCall(IERC1271.isValidSignature, (digest, signature)));
        return ok && result.length >= 32 && abi.decode(result, (bytes32)) == bytes32(IERC1271.isValidSignature.selector);
    }

    function _isOwnerOrApproved(address owner, uint256 agentId, address account) private view returns (bool) {
        return
            account == owner || _identity.getApproved(agentId) == account || _identity.isApprovedForAll(owner, account);
    }
}
