// SPDX-License-Identifier: CC0-1.0
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {EngagementRegistry} from "../src/EngagementRegistry.sol";
import {IEngagementRegistry} from "../src/IEngagementRegistry.sol";

/// @dev The smallest Identity Registry the Engagement Registry can read.
contract MockIdentityRegistry {
    mapping(uint256 => address) public ownerOf;
    mapping(uint256 => address) public getApproved;
    mapping(address => mapping(address => bool)) public isApprovedForAll;
    mapping(uint256 => address) public getAgentWallet;
    uint256 public count;

    function register(address owner) external returns (uint256 agentId) {
        agentId = ++count;
        ownerOf[agentId] = owner;
        getAgentWallet[agentId] = owner;
    }

    function transfer(uint256 agentId, address to) external {
        ownerOf[agentId] = to;
        getAgentWallet[agentId] = address(0);
        getApproved[agentId] = address(0);
    }

    function approve(uint256 agentId, address to) external {
        getApproved[agentId] = to;
    }

    function setApprovalForAll(address owner, address operator, bool approved) external {
        isApprovedForAll[owner][operator] = approved;
    }

    function setAgentWallet(uint256 agentId, address wallet) external {
        getAgentWallet[agentId] = wallet;
    }
}

/// @dev A contract client that accepts signatures from one key, as a multisig or smart account would.
contract ContractClient {
    address public immutable signer;

    constructor(address signer_) {
        signer = signer_;
    }

    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        (bytes32 r, bytes32 s, uint8 v) = (bytes32(signature[0:32]), bytes32(signature[32:64]), uint8(signature[64]));
        return ecrecover(hash, v, r, s) == signer ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }
}

contract EngagementRegistryTest is Test {
    MockIdentityRegistry identity;
    EngagementRegistry registry;

    address owner = makeAddr("owner");
    address stranger = makeAddr("stranger");
    uint256 providerKey = 0xA11CE;
    uint256 clientKey = 0xB0B;
    address provider;
    address client;
    uint256 agentId;

    function setUp() public {
        vm.warp(1_800_000_000);
        identity = new MockIdentityRegistry();
        registry = new EngagementRegistry(address(identity));
        provider = vm.addr(providerKey);
        client = vm.addr(clientKey);
        agentId = identity.register(owner);
    }

    function _digest(bytes32 structHash) internal view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", registry.DOMAIN_SEPARATOR(), structHash));
    }

    function _sign(uint256 key, bytes32 structHash) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, _digest(structHash));
        return abi.encodePacked(r, s, v);
    }

    function _providerHash(uint256 id, address who, address agentOwner, uint256 nonce, uint256 deadline)
        internal
        view
        returns (bytes32)
    {
        return keccak256(abi.encode(registry.PROVIDER_TYPEHASH(), id, who, agentOwner, nonce, deadline));
    }

    function _providerSig(uint256 key, uint256 id, address who, address agentOwner, uint256 nonce, uint256 deadline)
        internal
        view
        returns (bytes memory)
    {
        return _sign(key, _providerHash(id, who, agentOwner, nonce, deadline));
    }

    function _clientSig(
        uint256 key,
        address who,
        uint64 start,
        uint64 end,
        bytes32 termsHash,
        uint256 nonce,
        uint256 deadline
    ) internal view returns (bytes memory) {
        return _sign(
            key,
            keccak256(
                abi.encode(
                    registry.ENGAGEMENT_TYPEHASH(), agentId, who, provider, start, end, termsHash, nonce, deadline
                )
            )
        );
    }

    function _setProvider() internal {
        bytes memory sig = _providerSig(providerKey, agentId, provider, owner, 1, block.timestamp + 1 hours);
        vm.prank(owner);
        registry.setProvider(agentId, provider, 1, block.timestamp + 1 hours, sig);
    }

    function _open(uint64 start, uint64 end, uint256 nonce) internal returns (uint256) {
        bytes memory sig = _clientSig(clientKey, client, start, end, bytes32("terms"), nonce, block.timestamp + 1 hours);
        vm.prank(provider);
        return registry.openEngagement(
            agentId, client, start, end, "ipfs://terms", bytes32("terms"), nonce, block.timestamp + 1 hours, sig
        );
    }

    function _assertNoRuntime() internal view {
        (string memory kind, bytes32 measurement, bytes32 evidenceHash, bytes32 binding, uint64 setAt) =
            registry.runtimeOf(agentId);
        assertEq(bytes(kind).length, 0);
        assertEq(measurement, bytes32(0));
        assertEq(evidenceHash, bytes32(0));
        assertEq(binding, bytes32(0));
        assertEq(setAt, 0);
    }

    function test_constructorRefusesTheZeroAddress() public {
        vm.expectRevert(IEngagementRegistry.ZeroAddress.selector);
        new EngagementRegistry(address(0));
    }

    function test_registryRefusesEther() public {
        vm.deal(stranger, 1 ether);
        vm.prank(stranger);
        (bool sent,) = address(registry).call{value: 1}("");
        assertFalse(sent);

        vm.prank(owner);
        (bool called,) =
            address(registry).call{value: 0}(abi.encodeCall(registry.setProvider, (agentId, owner, 0, 0, "")));
        assertTrue(called);
        vm.deal(owner, 1 ether);
        vm.prank(owner);
        (bool paid,) =
            address(registry).call{value: 1}(abi.encodeCall(registry.setProvider, (agentId, owner, 0, 0, "")));
        assertFalse(paid);
        assertEq(address(registry).balance, 0);
    }

    function test_noFunctionTakesEther() public view {
        string memory artifact = vm.readFile("out/EngagementRegistry.sol/EngagementRegistry.json");
        for (uint256 i = 0; vm.keyExistsJson(artifact, string.concat(".abi[", vm.toString(i), "]")); i++) {
            string memory entry = string.concat(".abi[", vm.toString(i), "]");
            string memory kind = vm.parseJsonString(artifact, string.concat(entry, ".type"));
            assertNotEq(kind, "receive");
            assertNotEq(kind, "fallback");
            if (vm.keyExistsJson(artifact, string.concat(entry, ".stateMutability"))) {
                assertNotEq(vm.parseJsonString(artifact, string.concat(entry, ".stateMutability")), "payable", kind);
            }
        }
    }

    /// @dev Replacing or redirecting the code takes DELEGATECALL, CALLCODE or SELFDESTRUCT, so none of them may appear.
    function test_codeHasNoUpgradePath() public view {
        bytes memory code = address(registry).code;
        // The CBOR metadata at the end is data; its length is in the last two bytes.
        uint256 end = code.length - 2 - (uint256(uint8(code[code.length - 2])) << 8 | uint8(code[code.length - 1]));
        for (uint256 i = 0; i < end; i++) {
            uint8 op = uint8(code[i]);
            assertTrue(op != 0xf4 && op != 0xf2 && op != 0xff, "the code can delegate or destroy itself");
            if (op >= 0x60 && op <= 0x7f) i += op - 0x5f;
        }
    }

    function test_identityRegistryIsReported() public view {
        assertEq(registry.getIdentityRegistry(), address(identity));
    }

    function test_ownerNamesItselfProviderWithoutASignature() public {
        vm.prank(owner);
        registry.setProvider(agentId, owner, 0, 0, "");
        assertEq(registry.providerOf(agentId), owner);
    }

    function test_ownerNamesAProviderThatSigned() public {
        vm.expectEmit(true, true, true, true);
        emit IEngagementRegistry.ProviderSet(agentId, provider, owner);
        _setProvider();
        assertEq(registry.providerOf(agentId), provider);
        assertTrue(registry.nonceUsed(provider, 1));
    }

    function test_approvedAddressMayNameTheProvider() public {
        identity.approve(agentId, stranger);
        bytes memory sig = _providerSig(providerKey, agentId, provider, owner, 1, block.timestamp + 1);
        vm.prank(stranger);
        registry.setProvider(agentId, provider, 1, block.timestamp + 1, sig);
        assertEq(registry.providerOf(agentId), provider);
    }

    function test_providerCannotBeNamedWithoutItsSignature() public {
        bytes memory signedByClient = _providerSig(clientKey, agentId, provider, owner, 1, block.timestamp + 1);
        vm.prank(owner);
        vm.expectRevert(IEngagementRegistry.InvalidSignature.selector);
        registry.setProvider(agentId, provider, 1, block.timestamp + 1, signedByClient);
    }

    function test_strangerCannotNameAProvider() public {
        vm.prank(stranger);
        vm.expectRevert(IEngagementRegistry.NotAuthorized.selector);
        registry.setProvider(agentId, stranger, 0, 0, "");
    }

    function test_providerConsentCannotBeReplayedAfterItResigns() public {
        _setProvider();
        vm.prank(provider);
        registry.unsetProvider(agentId);
        assertEq(registry.providerOf(agentId), address(0));

        bytes memory sig = _providerSig(providerKey, agentId, provider, owner, 1, block.timestamp + 1 hours);
        vm.prank(owner);
        vm.expectRevert(IEngagementRegistry.NonceUsed.selector);
        registry.setProvider(agentId, provider, 1, block.timestamp + 1 hours, sig);
    }

    function test_expiredProviderSignatureIsRefused() public {
        bytes memory sig = _providerSig(providerKey, agentId, provider, owner, 1, block.timestamp - 1);
        vm.prank(owner);
        vm.expectRevert(IEngagementRegistry.SignatureExpired.selector);
        registry.setProvider(agentId, provider, 1, block.timestamp - 1, sig);
    }

    function test_transferOfTheAgentEndsTheProviderRecord() public {
        _setProvider();
        identity.transfer(agentId, stranger);
        assertEq(registry.providerOf(agentId), address(0));
    }

    function test_onlyOwnerOrProviderMayUnset() public {
        _setProvider();
        vm.prank(stranger);
        vm.expectRevert(IEngagementRegistry.NotAuthorized.selector);
        registry.unsetProvider(agentId);

        vm.prank(owner);
        registry.unsetProvider(agentId);
        assertEq(registry.providerOf(agentId), address(0));
    }

    function test_operatorForAllMayNameTheProvider() public {
        identity.setApprovalForAll(owner, stranger, true);
        bytes memory sig = _providerSig(providerKey, agentId, provider, owner, 1, block.timestamp + 1);
        vm.expectEmit(true, true, true, true);
        emit IEngagementRegistry.ProviderSet(agentId, provider, owner);
        vm.prank(stranger);
        registry.setProvider(agentId, provider, 1, block.timestamp + 1, sig);
        assertEq(registry.providerOf(agentId), provider);
    }

    function test_providerCannotBeTheZeroAddress() public {
        vm.prank(owner);
        vm.expectRevert(IEngagementRegistry.ZeroAddress.selector);
        registry.setProvider(agentId, address(0), 0, 0, "");
    }

    function test_namingItselfIgnoresNonceDeadlineAndSignature() public {
        vm.prank(owner);
        registry.setProvider(agentId, owner, 5, block.timestamp - 1, hex"deadbeef");
        assertEq(registry.providerOf(agentId), owner);
        assertFalse(registry.nonceUsed(owner, 5));
    }

    function test_strangerCannotNameAProviderEvenWithItsSignature() public {
        bytes memory sig = _providerSig(providerKey, agentId, provider, owner, 1, block.timestamp + 1);
        vm.prank(stranger);
        vm.expectRevert(IEngagementRegistry.NotAuthorized.selector);
        registry.setProvider(agentId, provider, 1, block.timestamp + 1, sig);
    }

    function test_providerConsentGivenToOneOwnerCannotBeUsedByTheNext() public {
        bytes memory sig = _providerSig(providerKey, agentId, provider, owner, 1, block.timestamp + 1 hours);
        identity.transfer(agentId, stranger);
        vm.prank(stranger);
        vm.expectRevert(IEngagementRegistry.InvalidSignature.selector);
        registry.setProvider(agentId, provider, 1, block.timestamp + 1 hours, sig);
    }

    function test_providerConsentIsForOneAgent() public {
        uint256 other = identity.register(owner);
        bytes memory sig = _providerSig(providerKey, other, provider, owner, 1, block.timestamp + 1 hours);
        vm.prank(owner);
        vm.expectRevert(IEngagementRegistry.InvalidSignature.selector);
        registry.setProvider(agentId, provider, 1, block.timestamp + 1 hours, sig);
    }

    function test_providerSignatureIsGoodUntilItsDeadline() public {
        bytes memory sig = _providerSig(providerKey, agentId, provider, owner, 1, block.timestamp);
        vm.prank(owner);
        registry.setProvider(agentId, provider, 1, block.timestamp, sig);
        assertEq(registry.providerOf(agentId), provider);
    }

    function test_approvedAddressAndOperatorMayUnset() public {
        _setProvider();
        identity.approve(agentId, stranger);
        vm.expectEmit(true, true, true, true);
        emit IEngagementRegistry.ProviderUnset(agentId, provider, stranger);
        vm.prank(stranger);
        registry.unsetProvider(agentId);

        address operator = makeAddr("operator");
        identity.setApprovalForAll(owner, operator, true);
        vm.prank(owner);
        registry.setProvider(agentId, owner, 0, 0, "");
        vm.expectEmit(true, true, true, true);
        emit IEngagementRegistry.ProviderUnset(agentId, owner, operator);
        vm.prank(operator);
        registry.unsetProvider(agentId);
        assertEq(registry.providerOf(agentId), address(0));
    }

    function test_providerMayResign() public {
        _setProvider();
        vm.expectEmit(true, true, true, true);
        emit IEngagementRegistry.ProviderUnset(agentId, provider, provider);
        vm.prank(provider);
        registry.unsetProvider(agentId);
    }

    function test_unsetWithoutAProviderReverts() public {
        vm.prank(owner);
        vm.expectRevert(IEngagementRegistry.NoProvider.selector);
        registry.unsetProvider(agentId);
    }

    function test_agentWithoutARecordHasNoProvider() public view {
        assertEq(registry.providerOf(agentId), address(0));
        assertEq(registry.providerOf(type(uint256).max), address(0));
    }

    function test_providerOpensAnEngagementTheClientSigned() public {
        _setProvider();
        uint64 start = uint64(block.timestamp + 1 days);
        uint64 end = uint64(block.timestamp + 31 days);
        uint256 id = _open(start, end, 7);

        IEngagementRegistry.Engagement memory e = registry.getEngagement(id);
        assertEq(e.agentId, agentId);
        assertEq(e.client, client);
        assertEq(e.provider, provider);
        assertEq(e.start, start);
        assertEq(e.end, end);
        assertEq(e.openedAt, block.timestamp);
        assertEq(e.termsHash, bytes32("terms"));
        assertEq(registry.getAgentEngagements(agentId).length, 1);
        assertEq(registry.getClientEngagements(client).length, 1);

        assertFalse(registry.isEngaged(agentId, client, start - 1));
        assertTrue(registry.isEngaged(agentId, client, start));
        assertTrue(registry.isEngaged(agentId, client, end - 1));
        assertFalse(registry.isEngaged(agentId, client, end));
        assertFalse(registry.isEngaged(agentId, stranger, start));
    }

    function test_startOfZeroMeansNowAndEndOfZeroMeansOpenEnded() public {
        _setProvider();
        uint256 id = _open(0, 0, 7);
        IEngagementRegistry.Engagement memory e = registry.getEngagement(id);
        assertEq(e.start, block.timestamp);
        assertEq(e.end, 0);
        assertTrue(registry.isEngaged(agentId, client, uint64(block.timestamp + 3650 days)));
    }

    function test_engagementCannotBeBackdated() public {
        _setProvider();
        uint64 start = uint64(block.timestamp - 1);
        bytes memory sig = _clientSig(clientKey, client, start, 0, bytes32(0), 7, block.timestamp + 1);
        vm.prank(provider);
        vm.expectRevert(IEngagementRegistry.InvalidTerm.selector);
        registry.openEngagement(agentId, client, start, 0, "", bytes32(0), 7, block.timestamp + 1, sig);
    }

    function test_endMustFollowStart() public {
        _setProvider();
        uint64 start = uint64(block.timestamp + 10);
        bytes memory sig = _clientSig(clientKey, client, start, start, bytes32(0), 7, block.timestamp + 1);
        vm.prank(provider);
        vm.expectRevert(IEngagementRegistry.InvalidTerm.selector);
        registry.openEngagement(agentId, client, start, start, "", bytes32(0), 7, block.timestamp + 1, sig);
    }

    function test_clientCannotBeNamedWithoutItsSignature() public {
        _setProvider();
        bytes memory signedByProvider = _clientSig(providerKey, client, 0, 0, bytes32(0), 7, block.timestamp + 1);
        vm.prank(provider);
        vm.expectRevert(IEngagementRegistry.InvalidSignature.selector);
        registry.openEngagement(agentId, client, 0, 0, "", bytes32(0), 7, block.timestamp + 1, signedByProvider);
    }

    function test_clientSignatureCoversTheTerms() public {
        _setProvider();
        bytes memory sig = _clientSig(clientKey, client, 0, 0, bytes32("terms"), 7, block.timestamp + 1);
        vm.prank(provider);
        vm.expectRevert(IEngagementRegistry.InvalidSignature.selector);
        registry.openEngagement(agentId, client, 0, 0, "", bytes32("other"), 7, block.timestamp + 1, sig);
    }

    function test_clientSignatureOpensOneEngagementOnly() public {
        _setProvider();
        _open(0, 0, 7);
        bytes memory sig = _clientSig(clientKey, client, 0, 0, bytes32("terms"), 7, block.timestamp + 1 hours);
        vm.prank(provider);
        vm.expectRevert(IEngagementRegistry.NonceUsed.selector);
        registry.openEngagement(
            agentId, client, 0, 0, "ipfs://terms", bytes32("terms"), 7, block.timestamp + 1 hours, sig
        );
    }

    function test_onlyTheProviderOpensEngagements() public {
        _setProvider();
        bytes memory sig = _clientSig(clientKey, client, 0, 0, bytes32(0), 7, block.timestamp + 1);
        vm.prank(owner);
        vm.expectRevert(IEngagementRegistry.NotAuthorized.selector);
        registry.openEngagement(agentId, client, 0, 0, "", bytes32(0), 7, block.timestamp + 1, sig);
    }

    function test_noEngagementWithoutAProvider() public {
        bytes memory sig = _clientSig(clientKey, client, 0, 0, bytes32(0), 7, block.timestamp + 1);
        vm.prank(provider);
        vm.expectRevert(IEngagementRegistry.NoProvider.selector);
        registry.openEngagement(agentId, client, 0, 0, "", bytes32(0), 7, block.timestamp + 1, sig);
    }

    function test_contractClientSignsThroughERC1271() public {
        _setProvider();
        ContractClient wallet = new ContractClient(client);
        bytes memory sig = _clientSig(clientKey, address(wallet), 0, 0, bytes32(0), 7, block.timestamp + 1);
        vm.prank(provider);
        uint256 id =
            registry.openEngagement(agentId, address(wallet), 0, 0, "", bytes32(0), 7, block.timestamp + 1, sig);
        assertEq(registry.getEngagement(id).client, address(wallet));
    }

    function test_clientCannotBeTheZeroAddress() public {
        _setProvider();
        vm.prank(provider);
        vm.expectRevert(IEngagementRegistry.ZeroAddress.selector);
        registry.openEngagement(agentId, address(0), 0, 0, "", bytes32(0), 7, block.timestamp + 1, "");
    }

    function test_endMustFollowAStartOfZero() public {
        _setProvider();
        uint64 end = uint64(block.timestamp);
        bytes memory sig = _clientSig(clientKey, client, 0, end, bytes32(0), 7, block.timestamp + 1);
        vm.prank(provider);
        vm.expectRevert(IEngagementRegistry.InvalidTerm.selector);
        registry.openEngagement(agentId, client, 0, end, "", bytes32(0), 7, block.timestamp + 1, sig);
    }

    function test_endBeforeTheStartIsRefused() public {
        _setProvider();
        uint64 start = uint64(block.timestamp + 10);
        bytes memory sig = _clientSig(clientKey, client, start, start - 1, bytes32(0), 7, block.timestamp + 1);
        vm.prank(provider);
        vm.expectRevert(IEngagementRegistry.InvalidTerm.selector);
        registry.openEngagement(agentId, client, start, start - 1, "", bytes32(0), 7, block.timestamp + 1, sig);
    }

    function test_expiredClientSignatureIsRefused() public {
        _setProvider();
        bytes memory sig = _clientSig(clientKey, client, 0, 0, bytes32(0), 7, block.timestamp - 1);
        vm.prank(provider);
        vm.expectRevert(IEngagementRegistry.SignatureExpired.selector);
        registry.openEngagement(agentId, client, 0, 0, "", bytes32(0), 7, block.timestamp - 1, sig);
    }

    function test_clientSignsTheStartAsPassed() public {
        _setProvider();
        uint64 resolved = uint64(block.timestamp);
        bytes memory sig = _clientSig(clientKey, client, resolved, 0, bytes32(0), 7, block.timestamp + 1);
        vm.prank(provider);
        vm.expectRevert(IEngagementRegistry.InvalidSignature.selector);
        registry.openEngagement(agentId, client, 0, 0, "", bytes32(0), 7, block.timestamp + 1, sig);
    }

    function test_clientSignatureNamesTheProvider() public {
        _setProvider();
        bytes memory sig = _sign(
            clientKey,
            keccak256(
                abi.encode(
                    registry.ENGAGEMENT_TYPEHASH(), agentId, client, stranger, 0, 0, bytes32(0), 7, block.timestamp + 1
                )
            )
        );
        vm.prank(provider);
        vm.expectRevert(IEngagementRegistry.InvalidSignature.selector);
        registry.openEngagement(agentId, client, 0, 0, "", bytes32(0), 7, block.timestamp + 1, sig);
    }

    function test_clientNonceIsRecordedAsUsed() public {
        _setProvider();
        assertFalse(registry.nonceUsed(client, 7));
        _open(0, 0, 7);
        assertTrue(registry.nonceUsed(client, 7));
        assertFalse(registry.nonceUsed(client, 8));
    }

    function test_engagementIdsStartAtOneAndIncrease() public {
        _setProvider();
        assertEq(_open(0, 0, 1), 1);
        assertEq(_open(0, 0, 2), 2);
        assertEq(_open(uint64(block.timestamp + 1 days), 0, 3), 3);
        uint256[] memory ids = registry.getAgentEngagements(agentId);
        assertEq(ids.length, 3);
        assertEq(ids[0], 1);
        assertEq(ids[2], 3);
        assertEq(registry.getClientEngagements(client), ids);
    }

    function test_openingEmitsTheResolvedStartAndTheTermsURI() public {
        _setProvider();
        uint64 end = uint64(block.timestamp + 30 days);
        bytes memory sig = _clientSig(clientKey, client, 0, end, bytes32("terms"), 7, block.timestamp + 1);
        vm.expectEmit(true, true, true, true);
        emit IEngagementRegistry.EngagementOpened(
            1, agentId, client, provider, uint64(block.timestamp), end, "ipfs://terms", bytes32("terms")
        );
        vm.prank(provider);
        registry.openEngagement(agentId, client, 0, end, "ipfs://terms", bytes32("terms"), 7, block.timestamp + 1, sig);
    }

    function test_providerMayEngageItselfWithoutASignature() public {
        _setProvider();
        vm.prank(provider);
        uint256 id = registry.openEngagement(agentId, provider, 0, 0, "", bytes32(0), 7, 0, hex"00");
        assertEq(registry.getEngagement(id).client, provider);
        assertFalse(registry.nonceUsed(provider, 7));
        assertTrue(registry.isEngaged(agentId, provider, uint64(block.timestamp)));
    }

    function test_agentMayHaveSeveralEngagementsAtOnce() public {
        _setProvider();
        _open(0, 0, 1);
        _open(0, uint64(block.timestamp + 1 days), 2);
        uint256 otherKey = 0xC0FFEE;
        address other = vm.addr(otherKey);
        bytes memory sig = _clientSig(otherKey, other, 0, 0, bytes32(0), 1, block.timestamp + 1);
        vm.prank(provider);
        registry.openEngagement(agentId, other, 0, 0, "", bytes32(0), 1, block.timestamp + 1, sig);

        assertEq(registry.getAgentEngagements(agentId).length, 3);
        assertEq(registry.getClientEngagements(client).length, 2);
        assertEq(registry.getClientEngagements(other).length, 1);
        assertTrue(registry.isEngaged(agentId, client, uint64(block.timestamp + 2 days)));
        assertTrue(registry.isEngaged(agentId, other, uint64(block.timestamp + 2 days)));
    }

    function test_clientEndsAnEngagementEarly() public {
        _setProvider();
        uint256 id = _open(0, uint64(block.timestamp + 30 days), 7);
        vm.warp(block.timestamp + 10 days);

        vm.expectEmit(true, true, true, true);
        emit IEngagementRegistry.EngagementEnded(id, agentId, client, uint64(block.timestamp));
        vm.prank(client);
        registry.endEngagement(id);

        assertEq(registry.getEngagement(id).end, block.timestamp);
        assertTrue(registry.isEngaged(agentId, client, uint64(block.timestamp - 1)));
        assertFalse(registry.isEngaged(agentId, client, uint64(block.timestamp)));
    }

    function test_endingBeforeTheStartLeavesARecordThatWasNeverActive() public {
        _setProvider();
        uint64 start = uint64(block.timestamp + 1 days);
        uint256 id = _open(start, 0, 7);
        vm.expectEmit(true, true, true, true);
        emit IEngagementRegistry.EngagementEnded(id, agentId, provider, start);
        vm.prank(provider);
        registry.endEngagement(id);
        assertEq(registry.getEngagement(id).end, start);
        assertFalse(registry.isEngaged(agentId, client, start));
    }

    function test_engagementEndedBeforeItsStartCannotBeEndedAgain() public {
        _setProvider();
        uint256 id = _open(uint64(block.timestamp + 1 days), 0, 7);
        vm.prank(client);
        registry.endEngagement(id);
        vm.prank(provider);
        vm.expectRevert(IEngagementRegistry.AlreadyEnded.selector);
        registry.endEngagement(id);
    }

    function test_anEndedEngagementCannotBeEndedAgain() public {
        _setProvider();
        uint256 id = _open(0, 0, 7);
        vm.warp(block.timestamp + 1);
        vm.prank(client);
        registry.endEngagement(id);
        vm.warp(block.timestamp + 1);
        vm.prank(client);
        vm.expectRevert(IEngagementRegistry.AlreadyEnded.selector);
        registry.endEngagement(id);
    }

    function test_strangerCannotEndAnEngagement() public {
        _setProvider();
        uint256 id = _open(0, 0, 7);
        vm.prank(stranger);
        vm.expectRevert(IEngagementRegistry.NotAuthorized.selector);
        registry.endEngagement(id);
    }

    function test_newOwnerMayEndAnEngagementItInherited() public {
        _setProvider();
        uint256 id = _open(0, 0, 7);
        identity.transfer(agentId, stranger);
        vm.warp(block.timestamp + 1);
        vm.prank(stranger);
        registry.endEngagement(id);
        assertEq(registry.getEngagement(id).end, block.timestamp);
    }

    function test_everyPartyTheSpecificationNamesMayEndAnEngagement() public {
        _setProvider();
        address operator = makeAddr("operator");
        address approved = makeAddr("approved");
        identity.setApprovalForAll(owner, operator, true);
        identity.approve(agentId, approved);
        address[4] memory enders = [provider, owner, approved, operator];
        for (uint256 i = 0; i < enders.length; i++) {
            uint256 id = _open(0, 0, 10 + i);
            vm.warp(block.timestamp + 1);
            vm.expectEmit(true, true, true, true);
            emit IEngagementRegistry.EngagementEnded(id, agentId, enders[i], uint64(block.timestamp));
            vm.prank(enders[i]);
            registry.endEngagement(id);
        }
    }

    function test_currentAndPreviousProviderMayEndAnEngagement() public {
        _setProvider();
        uint256 first = _open(0, 0, 1);
        uint256 second = _open(0, 0, 2);
        address next = makeAddr("next");
        vm.prank(owner);
        registry.setProvider(agentId, owner, 0, 0, "");
        identity.approve(agentId, next);
        vm.prank(next);
        registry.setProvider(agentId, next, 0, 0, "");
        identity.approve(agentId, address(0));
        assertEq(registry.providerOf(agentId), next);

        vm.warp(block.timestamp + 1);
        vm.prank(next);
        registry.endEngagement(first);
        vm.prank(provider);
        registry.endEngagement(second);
        assertEq(registry.getEngagement(first).end, block.timestamp);
        assertEq(registry.getEngagement(second).end, block.timestamp);
    }

    function test_providerSuspendedByATransferCannotEndAnEngagementItDidNotOpen() public {
        _setProvider();
        uint256 id = _open(0, 0, 7);
        address next = makeAddr("next");
        identity.approve(agentId, next);
        vm.prank(next);
        registry.setProvider(agentId, next, 0, 0, "");
        identity.transfer(agentId, stranger);
        assertEq(registry.providerOf(agentId), address(0));

        vm.warp(block.timestamp + 1);
        vm.prank(next);
        vm.expectRevert(IEngagementRegistry.NotAuthorized.selector);
        registry.endEngagement(id);
    }

    function test_formerOwnerCannotEndAnEngagement() public {
        _setProvider();
        uint256 id = _open(0, 0, 7);
        identity.transfer(agentId, stranger);
        vm.prank(owner);
        vm.expectRevert(IEngagementRegistry.NotAuthorized.selector);
        registry.endEngagement(id);
    }

    function test_engagementPastItsEndCannotBeEnded() public {
        _setProvider();
        uint64 end = uint64(block.timestamp + 1 days);
        uint256 id = _open(0, end, 7);
        vm.warp(end);
        vm.prank(client);
        vm.expectRevert(IEngagementRegistry.AlreadyEnded.selector);
        registry.endEngagement(id);
    }

    function test_endingInTheBlockItStartsLeavesARecordThatWasNeverActive() public {
        _setProvider();
        uint256 id = _open(0, 0, 7);
        vm.prank(client);
        registry.endEngagement(id);
        assertEq(registry.getEngagement(id).end, block.timestamp);
        assertFalse(registry.isEngaged(agentId, client, uint64(block.timestamp)));
        vm.prank(provider);
        vm.expectRevert(IEngagementRegistry.AlreadyEnded.selector);
        registry.endEngagement(id);
    }

    function test_unknownEngagementReverts() public {
        vm.expectRevert(IEngagementRegistry.UnknownEngagement.selector);
        registry.getEngagement(99);
        vm.expectRevert(IEngagementRegistry.UnknownEngagement.selector);
        registry.endEngagement(99);
        vm.expectRevert(IEngagementRegistry.UnknownEngagement.selector);
        registry.getEngagement(0);
        assertEq(registry.getAgentEngagements(agentId).length, 0);
        assertEq(registry.getClientEngagements(client).length, 0);
        assertFalse(registry.isEngaged(agentId, client, uint64(block.timestamp)));
    }

    function test_highSSignatureIsRefused() public {
        uint256 deadline = block.timestamp + 1;
        bytes32 digest = _digest(_providerHash(agentId, provider, owner, 1, deadline));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(providerKey, digest);
        bytes32 highS = bytes32(SECP256K1_ORDER - uint256(s));
        uint8 flipped = v == 27 ? 28 : 27;
        assertEq(ecrecover(digest, flipped, r, highS), provider);

        vm.prank(owner);
        vm.expectRevert(IEngagementRegistry.InvalidSignature.selector);
        registry.setProvider(agentId, provider, 1, deadline, abi.encodePacked(r, highS, flipped));
    }

    function test_signatureForAnotherRegistryIsRefused() public {
        EngagementRegistry other = new EngagementRegistry(address(identity));
        uint256 deadline = block.timestamp + 1;
        bytes32 structHash = _providerHash(agentId, provider, owner, 1, deadline);
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(providerKey, keccak256(abi.encodePacked("\x19\x01", other.DOMAIN_SEPARATOR(), structHash)));
        vm.prank(owner);
        vm.expectRevert(IEngagementRegistry.InvalidSignature.selector);
        registry.setProvider(agentId, provider, 1, deadline, abi.encodePacked(r, s, v));
    }

    function test_domainSeparatorFollowsTheChainId() public {
        bytes32 before = registry.DOMAIN_SEPARATOR();
        bytes memory sig = _providerSig(providerKey, agentId, provider, owner, 1, block.timestamp + 1);
        vm.chainId(block.chainid + 1);
        assertNotEq(registry.DOMAIN_SEPARATOR(), before);
        assertEq(
            registry.DOMAIN_SEPARATOR(),
            keccak256(
                abi.encode(
                    keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                    keccak256("EngagementRegistry"),
                    keccak256("1"),
                    block.chainid,
                    address(registry)
                )
            )
        );
        vm.prank(owner);
        vm.expectRevert(IEngagementRegistry.InvalidSignature.selector);
        registry.setProvider(agentId, provider, 1, block.timestamp + 1, sig);
    }

    /// @dev Reference values for the typed data and the binding; test/registry.test.ts checks the TypeScript side against
    ///      the same values.
    function test_publishedValues() public {
        address identityAt = 0x5555555555555555555555555555555555555555;
        address registryAt = 0x1111111111111111111111111111111111111111;
        vm.chainId(1);
        deployCodeTo("EngagementRegistry.t.sol:MockIdentityRegistry", identityAt);
        deployCodeTo("EngagementRegistry.sol:EngagementRegistry", abi.encode(identityAt), registryAt);
        EngagementRegistry fixedRegistry = EngagementRegistry(registryAt);
        MockIdentityRegistry fixedIdentity = MockIdentityRegistry(identityAt);
        for (uint256 i = 0; i < 22; i++) {
            fixedIdentity.register(owner);
        }
        fixedIdentity.setAgentWallet(22, 0x6666666666666666666666666666666666666666);

        assertEq(fixedRegistry.PROVIDER_TYPEHASH(), 0xdf718c73114de26554b9a09fb3d7a596901e7eb91a95f7d97bbac18ca8ab03b5);
        assertEq(
            fixedRegistry.ENGAGEMENT_TYPEHASH(), 0x07fb3c430d85b05e91024a8c2c1a2d450a9e8417345ff2883366dde2bd99a6ad
        );
        assertEq(fixedRegistry.DOMAIN_SEPARATOR(), 0x78a4a8c41198c1aca1cc57e59ea743642dc32a439c6bcb2b2641ac55669ef30c);
        assertEq(fixedRegistry.bindingOf(22), 0x398cf991b3c68dbb4a3a498fb567b5f67fb3ef33cfcde29b8a66bee2787e2591);

        bytes32 engagementStruct = keccak256(
            abi.encode(
                fixedRegistry.ENGAGEMENT_TYPEHASH(),
                uint256(22),
                0x2222222222222222222222222222222222222222,
                0x3333333333333333333333333333333333333333,
                uint64(0),
                uint64(1830000000),
                keccak256("terms"),
                uint256(1),
                uint256(1800003600)
            )
        );
        assertEq(engagementStruct, 0x4cb401018a6f2d19d20baf7e2fd065014fbb24ad4900bc094984d2b1b6205f25);
        assertEq(
            keccak256(abi.encodePacked("\x19\x01", fixedRegistry.DOMAIN_SEPARATOR(), engagementStruct)),
            0x7a9751389de5515034a0eb9d46d0bd3f70bf6912d996561f80405cfec3a97aac
        );

        bytes32 providerStruct = keccak256(
            abi.encode(
                fixedRegistry.PROVIDER_TYPEHASH(),
                uint256(22),
                0x3333333333333333333333333333333333333333,
                0x4444444444444444444444444444444444444444,
                uint256(1),
                uint256(1800003600)
            )
        );
        assertEq(providerStruct, 0x642c70f0003df2f8b35efbf24e404ea3b4b0569962e06b0a023a3878627998b8);
        assertEq(
            keccak256(abi.encodePacked("\x19\x01", fixedRegistry.DOMAIN_SEPARATOR(), providerStruct)),
            0xc22a0c25872dda110b01aefe1c831a9999de31eb7c32477f37043eecbe4d6258
        );
    }

    function test_bindingCommitsToChainRegistryAgentAndWallet() public view {
        assertEq(registry.bindingOf(agentId), keccak256(abi.encode(block.chainid, address(identity), agentId, owner)));
    }

    function test_providerRecordsRuntimeEvidence() public {
        _setProvider();
        bytes32 binding = registry.bindingOf(agentId);
        vm.expectEmit(true, true, true, true);
        emit IEngagementRegistry.RuntimeSet(
            agentId, provider, "tdx", bytes32("code"), "ipfs://quote", bytes32("quote"), binding
        );
        vm.prank(provider);
        registry.setRuntime(agentId, "tdx", bytes32("code"), "ipfs://quote", bytes32("quote"));

        (string memory kind, bytes32 measurement, bytes32 evidenceHash, bytes32 stored, uint64 setAt) =
            registry.runtimeOf(agentId);
        assertEq(kind, "tdx");
        assertEq(measurement, bytes32("code"));
        assertEq(evidenceHash, bytes32("quote"));
        assertEq(stored, binding);
        assertEq(setAt, block.timestamp);
    }

    function test_onlyTheProviderRecordsRuntimeEvidence() public {
        _setProvider();
        vm.prank(owner);
        vm.expectRevert(IEngagementRegistry.NotAuthorized.selector);
        registry.setRuntime(agentId, "tdx", bytes32("code"), "", bytes32(0));
    }

    function test_noRuntimeEvidenceForAnAgentWithoutAWallet() public {
        _setProvider();
        identity.setAgentWallet(agentId, address(0));
        vm.prank(provider);
        vm.expectRevert(IEngagementRegistry.ZeroAddress.selector);
        registry.setRuntime(agentId, "tdx", bytes32("code"), "", bytes32("quote"));
    }

    function test_runtimeRecordGoesStaleWhenTheWalletChanges() public {
        _setProvider();
        vm.prank(provider);
        registry.setRuntime(agentId, "tdx", bytes32("code"), "", bytes32("quote"));
        identity.setAgentWallet(agentId, stranger);
        _assertNoRuntime();
    }

    function test_runtimeRecordGoesStaleWhenTheProviderChanges() public {
        _setProvider();
        vm.prank(provider);
        registry.setRuntime(agentId, "tdx", bytes32("code"), "", bytes32("quote"));
        vm.prank(owner);
        registry.setProvider(agentId, owner, 0, 0, "");
        _assertNoRuntime();
    }

    function test_runtimeRecordStaysRetiredWhenItsProviderReturns() public {
        _setProvider();
        vm.prank(provider);
        registry.setRuntime(agentId, "tdx", bytes32("code"), "", bytes32("quote"));
        vm.prank(owner);
        registry.setProvider(agentId, owner, 0, 0, "");
        bytes memory sig = _providerSig(providerKey, agentId, provider, owner, 2, block.timestamp + 1 hours);
        vm.prank(owner);
        registry.setProvider(agentId, provider, 2, block.timestamp + 1 hours, sig);
        _assertNoRuntime();
    }

    function test_removingTheProviderRetiresTheRuntimeRecord() public {
        _setProvider();
        vm.prank(provider);
        registry.setRuntime(agentId, "tdx", bytes32("code"), "", bytes32("quote"));
        vm.prank(provider);
        registry.unsetProvider(agentId);
        bytes memory sig = _providerSig(providerKey, agentId, provider, owner, 2, block.timestamp + 1 hours);
        vm.prank(owner);
        registry.setProvider(agentId, provider, 2, block.timestamp + 1 hours, sig);
        _assertNoRuntime();
    }

    function test_runtimeOfIsEmptyWithoutARecord() public view {
        _assertNoRuntime();
    }

    function test_runtimeRecordGoesStaleWhenTheAgentIsTransferred() public {
        _setProvider();
        vm.prank(provider);
        registry.setRuntime(agentId, "tdx", bytes32("code"), "", bytes32("quote"));
        identity.transfer(agentId, stranger);
        identity.setAgentWallet(agentId, owner);
        _assertNoRuntime();
    }

    function test_runtimeEvidenceNeedsAProvider() public {
        vm.prank(owner);
        vm.expectRevert(IEngagementRegistry.NoProvider.selector);
        registry.setRuntime(agentId, "tdx", bytes32("code"), "", bytes32("quote"));

        _setProvider();
        identity.transfer(agentId, stranger);
        vm.prank(provider);
        vm.expectRevert(IEngagementRegistry.NoProvider.selector);
        registry.setRuntime(agentId, "tdx", bytes32("code"), "", bytes32("quote"));
    }

    function test_newerRuntimeEvidenceReplacesTheOld() public {
        _setProvider();
        vm.prank(provider);
        registry.setRuntime(agentId, "tdx", bytes32("old"), "", bytes32("quote"));
        vm.warp(block.timestamp + 1 days);
        vm.prank(provider);
        registry.setRuntime(agentId, "sev-snp", bytes32("new"), "", bytes32("report"));
        (string memory kind, bytes32 measurement, bytes32 evidenceHash,, uint64 setAt) = registry.runtimeOf(agentId);
        assertEq(kind, "sev-snp");
        assertEq(measurement, bytes32("new"));
        assertEq(evidenceHash, bytes32("report"));
        assertEq(setAt, block.timestamp);
    }
}
