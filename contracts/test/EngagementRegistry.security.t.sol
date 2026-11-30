// SPDX-License-Identifier: CC0-1.0
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {EngagementRegistry} from "../src/EngagementRegistry.sol";
import {IEngagementRegistry} from "../src/IEngagementRegistry.sol";
import {IdentityRegistry} from "./mocks/IdentityRegistry.sol";
import {
    AcceptAllSigner,
    GasBurningSigner,
    IEndEngagement,
    KeySigner,
    ReentrantSigner,
    RevertingSigner
} from "./mocks/Signers.sol";

contract EngagementRegistrySecurityTest is Test {
    IdentityRegistry identity;
    EngagementRegistry registry;

    address owner = makeAddr("owner");
    address operator = makeAddr("operator");
    address stranger = makeAddr("stranger");
    uint256 providerKey = 0xA11CE;
    uint256 clientKey = 0xB0B;
    address provider;
    address client;
    uint256 agentId;

    function setUp() public {
        vm.warp(1_800_000_000);
        identity = new IdentityRegistry();
        registry = new EngagementRegistry(address(identity));
        provider = vm.addr(providerKey);
        client = vm.addr(clientKey);
        agentId = identity.register(owner);
    }

    function _sign(uint256 key, bytes32 structHash) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(key, keccak256(abi.encodePacked("\x19\x01", registry.DOMAIN_SEPARATOR(), structHash)));
        return abi.encodePacked(r, s, v);
    }

    function _providerSig(uint256 id, address agentOwner, uint256 nonce) internal view returns (bytes memory) {
        return _sign(
            providerKey,
            keccak256(abi.encode(registry.PROVIDER_TYPEHASH(), id, provider, agentOwner, nonce, block.timestamp))
        );
    }

    function _clientSig(uint256 key, uint256 id, address who, address by, uint256 nonce)
        internal
        view
        returns (bytes memory)
    {
        return _sign(
            key,
            keccak256(abi.encode(registry.ENGAGEMENT_TYPEHASH(), id, who, by, 0, 0, bytes32(0), nonce, block.timestamp))
        );
    }

    function _nameProvider() internal {
        bytes memory sig = _providerSig(agentId, owner, 0);
        vm.prank(owner);
        registry.setProvider(agentId, provider, 0, block.timestamp, sig);
    }

    function _openFor(address who, uint256 key, uint256 nonce) internal returns (uint256) {
        bytes memory sig = _clientSig(key, agentId, who, provider, nonce);
        vm.prank(provider);
        return registry.openEngagement(agentId, who, 0, 0, "", bytes32(0), nonce, block.timestamp, sig);
    }

    function _setRuntime() internal {
        vm.prank(provider);
        registry.setRuntime(agentId, "tdx", bytes32("code"), "", bytes32("quote"));
    }

    function _runtimeSetAt() internal view returns (uint64 setAt) {
        (,,,, setAt) = registry.runtimeOf(agentId);
    }

    function test_isValidSignatureRunsWithoutWriteAccess() public {
        _nameProvider();
        ReentrantSigner signer = new ReentrantSigner(IEndEngagement(address(registry)), 1);
        vm.prank(provider);
        registry.openEngagement(agentId, address(signer), 0, 0, "", bytes32(0), 1, block.timestamp, "");
        vm.warp(block.timestamp + 1);

        vm.prank(provider);
        registry.openEngagement(agentId, address(signer), 0, 0, "", bytes32(0), 2, block.timestamp, "");
        assertEq(registry.getEngagement(1).end, 0);

        signer.isValidSignature(bytes32(0), "");
        assertEq(registry.getEngagement(1).end, block.timestamp);
    }

    function test_contractThatBurnsAllGasIsRefused() public {
        _nameProvider();
        GasBurningSigner signer = new GasBurningSigner();
        vm.prank(provider);
        vm.expectRevert(IEngagementRegistry.InvalidSignature.selector);
        registry.openEngagement(agentId, address(signer), 0, 0, "", bytes32(0), 1, block.timestamp, "");

        vm.prank(provider);
        (bool ok,) = address(registry).call{gas: 1_000_000}(
            abi.encodeCall(
                registry.openEngagement, (agentId, address(signer), 0, 0, "", bytes32(0), 1, block.timestamp, "")
            )
        );
        assertFalse(ok);
        assertEq(registry.getAgentEngagements(agentId).length, 0);
    }

    function test_contractThatRevertsIsRefused() public {
        RevertingSigner signer = new RevertingSigner();
        vm.prank(owner);
        vm.expectRevert(IEngagementRegistry.InvalidSignature.selector);
        registry.setProvider(agentId, address(signer), 1, block.timestamp, "");

        _nameProvider();
        vm.prank(provider);
        vm.expectRevert(IEngagementRegistry.InvalidSignature.selector);
        registry.openEngagement(agentId, address(signer), 0, 0, "", bytes32(0), 1, block.timestamp, "");
    }

    function test_contractThatChangesItsAnswerLeavesTheRecordAsItWas() public {
        _nameProvider();
        KeySigner wallet = new KeySigner(client);
        uint256 id = _openFor(address(wallet), clientKey, 1);
        wallet.setAccepting(false);

        IEngagementRegistry.Engagement memory e = registry.getEngagement(id);
        assertEq(e.client, address(wallet));
        assertTrue(registry.isEngaged(agentId, address(wallet), uint64(block.timestamp)));

        bytes memory sig = _clientSig(clientKey, agentId, address(wallet), provider, 2);
        vm.prank(provider);
        vm.expectRevert(IEngagementRegistry.InvalidSignature.selector);
        registry.openEngagement(agentId, address(wallet), 0, 0, "", bytes32(0), 2, block.timestamp, sig);
    }

    function test_delegatedAccountSignsWithItsKeyWhateverItsCodeSays() public {
        _nameProvider();
        RevertingSigner code = new RevertingSigner();
        vm.signAndAttachDelegation(address(code), clientKey);
        assertEq(client.code.length, 23);
        uint256 id = _openFor(client, clientKey, 1);
        assertEq(registry.getEngagement(id).client, client);
    }

    function test_delegatedAccountIsTrustedToAnswerForItself() public {
        _nameProvider();
        AcceptAllSigner code = new AcceptAllSigner();
        vm.signAndAttachDelegation(address(code), clientKey);
        vm.prank(provider);
        uint256 id = registry.openEngagement(agentId, client, 0, 0, "", bytes32(0), 1, block.timestamp, hex"00");
        assertEq(registry.getEngagement(id).client, client);
    }

    function test_highSReachesAContractSignerAsItIs() public {
        _nameProvider();
        KeySigner wallet = new KeySigner(client);
        bytes32 digest = keccak256(
            abi.encodePacked(
                "\x19\x01",
                registry.DOMAIN_SEPARATOR(),
                keccak256(
                    abi.encode(
                        registry.ENGAGEMENT_TYPEHASH(),
                        agentId,
                        address(wallet),
                        provider,
                        0,
                        0,
                        bytes32(0),
                        1,
                        block.timestamp
                    )
                )
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(clientKey, digest);
        bytes memory highS = abi.encodePacked(r, bytes32(SECP256K1_ORDER - uint256(s)), v == 27 ? uint8(28) : 27);
        vm.prank(provider);
        registry.openEngagement(agentId, address(wallet), 0, 0, "", bytes32(0), 1, block.timestamp, highS);

        bytes memory low = abi.encodePacked(r, s, v);
        vm.prank(provider);
        vm.expectRevert(IEngagementRegistry.NonceUsed.selector);
        registry.openEngagement(agentId, address(wallet), 0, 0, "", bytes32(0), 1, block.timestamp, low);
    }

    function test_providerSignatureWorksOnceForTheOwnerOrAnApprovedOperator() public {
        bytes memory sig = _providerSig(agentId, owner, 1);
        vm.prank(stranger);
        vm.expectRevert(IEngagementRegistry.NotAuthorized.selector);
        registry.setProvider(agentId, provider, 1, block.timestamp, sig);

        identity.setApprovalForAll(owner, operator, true);
        vm.expectEmit(true, true, true, true);
        emit IEngagementRegistry.ProviderSet(agentId, provider, owner);
        vm.prank(operator);
        registry.setProvider(agentId, provider, 1, block.timestamp, sig);

        vm.prank(owner);
        vm.expectRevert(IEngagementRegistry.NonceUsed.selector);
        registry.setProvider(agentId, provider, 1, block.timestamp, sig);
        assertEq(registry.providerOf(agentId), provider);
    }

    function test_clientSignatureWorksOnlyForTheProviderAndAgentItNames() public {
        _nameProvider();
        bytes memory sig = _clientSig(clientKey, agentId, client, provider, 1);
        vm.prank(stranger);
        vm.expectRevert(IEngagementRegistry.NotAuthorized.selector);
        registry.openEngagement(agentId, client, 0, 0, "", bytes32(0), 1, block.timestamp, sig);

        uint256 own = identity.register(stranger);
        vm.prank(stranger);
        registry.setProvider(own, stranger, 0, 0, "");
        vm.prank(stranger);
        vm.expectRevert(IEngagementRegistry.InvalidSignature.selector);
        registry.openEngagement(own, client, 0, 0, "", bytes32(0), 1, block.timestamp, sig);
    }

    function test_clientConsentDoesNotNameTheOwner() public {
        _nameProvider();
        bytes memory sig = _clientSig(clientKey, agentId, client, provider, 1);
        identity.transfer(agentId, stranger);
        bytes memory consent = _providerSig(agentId, stranger, 1);
        vm.prank(stranger);
        registry.setProvider(agentId, provider, 1, block.timestamp, consent);

        vm.prank(provider);
        uint256 id = registry.openEngagement(agentId, client, 0, 0, "", bytes32(0), 1, block.timestamp, sig);
        assertEq(registry.getEngagement(id).client, client);
    }

    function test_onlyTheProviderGrowsAnAgentsListAndOnlyWithConsentAClientsList() public {
        _nameProvider();
        vm.prank(stranger);
        vm.expectRevert(IEngagementRegistry.NotAuthorized.selector);
        registry.openEngagement(agentId, stranger, 0, 0, "", bytes32(0), 1, block.timestamp, "");

        vm.prank(provider);
        vm.expectRevert(IEngagementRegistry.InvalidSignature.selector);
        registry.openEngagement(agentId, client, 0, 0, "", bytes32(0), 1, block.timestamp, "");
        assertEq(registry.getClientEngagements(client).length, 0);

        for (uint256 i = 0; i < 10; i++) {
            vm.prank(provider);
            registry.openEngagement(agentId, provider, 0, 0, "", bytes32(0), 0, 0, "");
        }
        assertEq(registry.getAgentEngagements(agentId).length, 10);
        assertEq(registry.getClientEngagements(provider).length, 10);
    }

    function test_isEngagedCostGrowsWithTheAgentsList() public {
        _nameProvider();
        for (uint256 i = 0; i < 200; i++) {
            vm.prank(provider);
            registry.openEngagement(agentId, provider, 0, 0, "", bytes32(0), 0, 0, "");
        }
        vm.cool(address(registry));
        uint256 before = gasleft();
        assertFalse(registry.isEngaged(agentId, client, uint64(block.timestamp)));
        uint256 perEngagement = (before - gasleft()) / 200;
        assertGt(perEngagement, 4_000);
        assertLt(perEngagement, 5_000);
    }

    function test_storedRecordsStayReadableAndEndableWhileTheIdentityRegistryIsDown() public {
        _nameProvider();
        uint256 id = _openFor(client, clientKey, 1);
        _setRuntime();
        uint256 other = identity.register(owner);
        identity.setDown(true);

        assertEq(registry.getIdentityRegistry(), address(identity));
        assertEq(registry.getEngagement(id).client, client);
        assertEq(registry.getAgentEngagements(agentId).length, 1);
        assertEq(registry.getClientEngagements(client).length, 1);
        assertTrue(registry.isEngaged(agentId, client, uint64(block.timestamp)));
        assertTrue(registry.nonceUsed(client, 1));
        assertNotEq(registry.DOMAIN_SEPARATOR(), bytes32(0));
        assertEq(registry.providerOf(other), address(0));
        (,,,, uint64 setAt) = registry.runtimeOf(other);
        assertEq(setAt, 0);

        vm.expectRevert(IdentityRegistry.Unavailable.selector);
        registry.providerOf(agentId);
        vm.expectRevert(IdentityRegistry.Unavailable.selector);
        registry.runtimeOf(agentId);
        vm.expectRevert(IdentityRegistry.Unavailable.selector);
        registry.bindingOf(agentId);
        vm.prank(owner);
        vm.expectRevert(IdentityRegistry.Unavailable.selector);
        registry.setProvider(agentId, owner, 0, 0, "");
        vm.prank(provider);
        vm.expectRevert(IdentityRegistry.Unavailable.selector);
        registry.openEngagement(agentId, provider, 0, 0, "", bytes32(0), 0, 0, "");
        vm.prank(provider);
        vm.expectRevert(IdentityRegistry.Unavailable.selector);
        registry.setRuntime(agentId, "tdx", bytes32("code"), "", bytes32("quote"));
        vm.prank(owner);
        vm.expectRevert(IdentityRegistry.Unavailable.selector);
        registry.endEngagement(id);

        vm.warp(block.timestamp + 1);
        vm.prank(client);
        registry.endEngagement(id);
        vm.prank(provider);
        registry.unsetProvider(agentId);
    }

    function test_identityRegistryUpgradeCannotRewriteRecordsOrSkipConsent() public {
        _nameProvider();
        uint256 id = _openFor(client, clientKey, 1);
        bytes memory pending = _clientSig(clientKey, agentId, client, provider, 2);
        address newOwner = makeAddr("newOwner");
        identity.setOverrideOwner(newOwner);
        assertEq(registry.providerOf(agentId), address(0));

        vm.prank(newOwner);
        vm.expectRevert(IEngagementRegistry.InvalidSignature.selector);
        registry.setProvider(agentId, provider, 1, block.timestamp, "");

        vm.prank(newOwner);
        registry.setProvider(agentId, newOwner, 0, 0, "");
        vm.prank(newOwner);
        vm.expectRevert(IEngagementRegistry.InvalidSignature.selector);
        registry.openEngagement(agentId, client, 0, 0, "", bytes32(0), 2, block.timestamp, pending);
        vm.prank(newOwner);
        uint256 own = registry.openEngagement(agentId, newOwner, 0, 0, "", bytes32(0), 0, 0, "");
        assertEq(own, id + 1);

        vm.warp(block.timestamp + 1 days);
        vm.prank(newOwner);
        registry.endEngagement(id);
        IEngagementRegistry.Engagement memory e = registry.getEngagement(id);
        assertEq(e.client, client);
        assertEq(e.provider, provider);
        assertEq(e.start, 1_800_000_000);
        assertEq(e.end, block.timestamp);
        assertTrue(registry.isEngaged(agentId, client, uint64(block.timestamp - 1)));
        vm.prank(newOwner);
        vm.expectRevert(IEngagementRegistry.AlreadyEnded.selector);
        registry.endEngagement(id);
    }

    function test_afterABurnTheClientCanEndAndTheProviderCanResign() public {
        _nameProvider();
        uint256 id = _openFor(client, clientKey, 1);
        _setRuntime();
        identity.burn(agentId);
        bytes memory missing = abi.encodeWithSelector(IdentityRegistry.ERC721NonexistentToken.selector, agentId);

        vm.expectRevert(missing);
        registry.providerOf(agentId);
        vm.expectRevert(missing);
        registry.runtimeOf(agentId);
        vm.prank(owner);
        vm.expectRevert(missing);
        registry.endEngagement(id);
        assertTrue(registry.isEngaged(agentId, client, uint64(block.timestamp)));

        vm.warp(block.timestamp + 1);
        vm.prank(client);
        registry.endEngagement(id);
        vm.prank(provider);
        registry.unsetProvider(agentId);
        assertEq(registry.providerOf(agentId), address(0));
    }

    function test_providerRecordAppliesAgainWhenTheAgentReturnsToTheStoredOwner() public {
        _nameProvider();
        identity.transfer(agentId, stranger);
        assertEq(registry.providerOf(agentId), address(0));
        identity.transfer(agentId, owner);
        assertEq(registry.providerOf(agentId), provider);
    }

    function test_evidenceAppliesAgainWhenTheWalletReturns() public {
        _nameProvider();
        _setRuntime();
        identity.setAgentWallet(agentId, stranger);
        assertEq(_runtimeSetAt(), 0);
        identity.setAgentWallet(agentId, owner);
        assertEq(_runtimeSetAt(), block.timestamp);
    }

    function test_engagementAtTheLastUint64Second() public {
        _nameProvider();
        vm.warp(type(uint64).max);
        vm.prank(provider);
        vm.expectRevert(IEngagementRegistry.InvalidTerm.selector);
        registry.openEngagement(agentId, provider, 0, type(uint64).max, "", bytes32(0), 0, 0, "");

        vm.prank(provider);
        uint256 id = registry.openEngagement(agentId, provider, 0, 0, "", bytes32(0), 0, 0, "");
        assertEq(registry.getEngagement(id).start, type(uint64).max);
        assertTrue(registry.isEngaged(agentId, provider, type(uint64).max));

        vm.prank(provider);
        registry.endEngagement(id);
        assertEq(registry.getEngagement(id).end, type(uint64).max);
        assertFalse(registry.isEngaged(agentId, provider, type(uint64).max));
        vm.prank(provider);
        vm.expectRevert(IEngagementRegistry.AlreadyEnded.selector);
        registry.endEngagement(id);
    }

    function test_engagementAtTheTopOfTheRange() public {
        _nameProvider();
        uint64 max = type(uint64).max;
        vm.prank(provider);
        registry.openEngagement(agentId, provider, max - 1, max, "", bytes32(0), 0, 0, "");
        assertTrue(registry.isEngaged(agentId, provider, max - 1));
        assertFalse(registry.isEngaged(agentId, provider, max));

        vm.prank(provider);
        uint256 id = registry.openEngagement(agentId, provider, max, 0, "", bytes32(0), 0, 0, "");
        assertTrue(registry.isEngaged(agentId, provider, max));
        vm.prank(provider);
        registry.endEngagement(id);
        assertEq(registry.getEngagement(id).end, max);
        assertFalse(registry.isEngaged(agentId, provider, max));
    }

    function test_blockTimesPastUint64AreRefused() public {
        _nameProvider();
        vm.warp(uint256(type(uint64).max) + 1);
        vm.prank(provider);
        vm.expectRevert(IEngagementRegistry.InvalidTerm.selector);
        registry.openEngagement(agentId, provider, 0, 0, "", bytes32(0), 0, 0, "");
        vm.prank(provider);
        vm.expectRevert(IEngagementRegistry.InvalidTerm.selector);
        registry.openEngagement(agentId, provider, type(uint64).max, 0, "", bytes32(0), 0, 0, "");
    }

    function test_evidenceRecordedAtTimeZeroReadsAsAbsent() public {
        _nameProvider();
        vm.warp(0);
        _setRuntime();
        assertEq(_runtimeSetAt(), 0);
    }
}
