// SPDX-License-Identifier: CC0-1.0
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {EngagementRegistry} from "../src/EngagementRegistry.sol";
import {IEngagementRegistry} from "../src/IEngagementRegistry.sol";
import {IdentityRegistry} from "./mocks/IdentityRegistry.sol";
import {KeySigner, MAGIC, RawSigner} from "./mocks/Signers.sol";

contract EngagementRegistryFuzzTest is Test {
    uint8 constant OWNER = 0;
    uint8 constant APPROVED = 1;
    uint8 constant OPERATOR = 2;
    uint8 constant PROVIDER = 3;
    uint8 constant CLIENT = 4;
    uint8 constant STRANGER = 5;

    IdentityRegistry identity;
    EngagementRegistry registry;

    address owner = makeAddr("owner");
    address approved = makeAddr("approved");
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
        identity.approve(agentId, approved);
        identity.setApprovalForAll(owner, operator, true);
    }

    function _actor(uint8 role) internal view returns (address) {
        role %= 6;
        if (role == OWNER) return owner;
        if (role == APPROVED) return approved;
        if (role == OPERATOR) return operator;
        if (role == PROVIDER) return provider;
        if (role == CLIENT) return client;
        return stranger;
    }

    function _isPrivileged(address account) internal view returns (bool) {
        return
            account == owner || account == approved || account == operator || account == provider || account == client;
    }

    function _domain(string memory version, uint256 chainId, address verifyingContract)
        internal
        pure
        returns (bytes32)
    {
        return keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("EngagementRegistry"),
                keccak256(bytes(version)),
                chainId,
                verifyingContract
            )
        );
    }

    function _sign(uint256 key, bytes32 domain, bytes32 structHash) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
        return abi.encodePacked(r, s, v);
    }

    function _providerHash(uint256 id, address who, address agentOwner, uint256 nonce, uint256 deadline)
        internal
        view
        returns (bytes32)
    {
        return keccak256(abi.encode(registry.PROVIDER_TYPEHASH(), id, who, agentOwner, nonce, deadline));
    }

    function _engagementHash(address who, uint64 start, uint64 end, bytes32 termsHash, uint256 nonce, uint256 deadline)
        internal
        view
        returns (bytes32)
    {
        return keccak256(
            abi.encode(registry.ENGAGEMENT_TYPEHASH(), agentId, who, provider, start, end, termsHash, nonce, deadline)
        );
    }

    function _providerSig(uint256 nonce, uint256 deadline) internal view returns (bytes memory) {
        return _sign(providerKey, registry.DOMAIN_SEPARATOR(), _providerHash(agentId, provider, owner, nonce, deadline));
    }

    function _clientSig(uint64 start, uint64 end, bytes32 termsHash, uint256 nonce, uint256 deadline)
        internal
        view
        returns (bytes memory)
    {
        return _sign(
            clientKey, registry.DOMAIN_SEPARATOR(), _engagementHash(client, start, end, termsHash, nonce, deadline)
        );
    }

    function _nameProvider() internal {
        bytes memory sig = _providerSig(0, block.timestamp);
        vm.prank(owner);
        registry.setProvider(agentId, provider, 0, block.timestamp, sig);
    }

    function _open(uint64 start, uint64 end, uint256 nonce) internal returns (uint256) {
        bytes memory sig = _clientSig(start, end, bytes32("terms"), nonce, block.timestamp);
        vm.prank(provider);
        return registry.openEngagement(agentId, client, start, end, "", bytes32("terms"), nonce, block.timestamp, sig);
    }

    function _assertNoRuntime(uint256 id) internal view {
        (string memory kind, bytes32 measurement, bytes32 evidenceHash, bytes32 binding, uint64 setAt) =
            registry.runtimeOf(id);
        assertEq(bytes(kind).length, 0);
        assertEq(measurement, bytes32(0));
        assertEq(evidenceHash, bytes32(0));
        assertEq(binding, bytes32(0));
        assertEq(setAt, 0);
    }

    function testFuzz_providerSignatureIsAccepted(uint256 key, uint256 nonce, uint256 deadline, uint8 role) public {
        key = bound(key, 1, SECP256K1_ORDER - 1);
        deadline = bound(deadline, block.timestamp, type(uint256).max);
        address caller = _actor(uint8(bound(role, OWNER, OPERATOR)));
        address named = vm.addr(key);
        vm.assume(named != caller);
        bytes memory sig =
            _sign(key, registry.DOMAIN_SEPARATOR(), _providerHash(agentId, named, owner, nonce, deadline));

        vm.expectEmit(true, true, true, true);
        emit IEngagementRegistry.ProviderSet(agentId, named, owner);
        vm.prank(caller);
        registry.setProvider(agentId, named, nonce, deadline, sig);
        assertEq(registry.providerOf(agentId), named);
        assertTrue(registry.nonceUsed(named, nonce));
    }

    function testFuzz_onlyTheOwnerOrAnApprovedAddressNamesAProvider(address caller, bool itself) public {
        vm.assume(caller != owner && caller != approved && caller != operator && caller != address(0));
        address named = itself ? caller : provider;
        bytes memory sig = _providerSig(1, block.timestamp);
        vm.prank(caller);
        vm.expectRevert(IEngagementRegistry.NotAuthorized.selector);
        registry.setProvider(agentId, named, 1, block.timestamp, sig);
    }

    function testFuzz_namingItselfIgnoresTheSignatureFields(
        uint8 role,
        uint256 nonce,
        uint256 deadline,
        bytes calldata signature
    ) public {
        address caller = _actor(uint8(bound(role, OWNER, OPERATOR)));
        vm.prank(caller);
        registry.setProvider(agentId, caller, nonce, deadline, signature);
        assertEq(registry.providerOf(agentId), caller);
        assertFalse(registry.nonceUsed(caller, nonce));
    }

    function testFuzz_zeroProviderIsRefused(uint8 role, uint256 nonce, bytes calldata signature) public {
        vm.prank(_actor(role));
        vm.expectRevert(IEngagementRegistry.ZeroAddress.selector);
        registry.setProvider(agentId, address(0), nonce, block.timestamp, signature);
    }

    function testFuzz_expiredProviderSignatureIsRefused(uint256 deadline) public {
        deadline = bound(deadline, 0, block.timestamp - 1);
        bytes memory sig = _providerSig(1, deadline);
        vm.prank(owner);
        vm.expectRevert(IEngagementRegistry.SignatureExpired.selector);
        registry.setProvider(agentId, provider, 1, deadline, sig);
    }

    function testFuzz_aNonceIsSpentOnceAcrossAgentsAndMessages(uint256 nonce, bool spentAsClient) public {
        uint256 other = identity.register(owner);
        bytes32 domain = registry.DOMAIN_SEPARATOR();
        if (spentAsClient) {
            vm.prank(owner);
            registry.setProvider(other, owner, 0, 0, "");
            bytes32 structHash = keccak256(
                abi.encode(
                    registry.ENGAGEMENT_TYPEHASH(), other, provider, owner, 0, 0, bytes32(0), nonce, block.timestamp
                )
            );
            bytes memory consent = _sign(providerKey, domain, structHash);
            vm.prank(owner);
            registry.openEngagement(other, provider, 0, 0, "", bytes32(0), nonce, block.timestamp, consent);
        } else {
            bytes memory consent =
                _sign(providerKey, domain, _providerHash(other, provider, owner, nonce, block.timestamp));
            vm.prank(owner);
            registry.setProvider(other, provider, nonce, block.timestamp, consent);
        }
        assertTrue(registry.nonceUsed(provider, nonce));

        bytes memory sig = _providerSig(nonce, block.timestamp);
        vm.prank(owner);
        vm.expectRevert(IEngagementRegistry.NonceUsed.selector);
        registry.setProvider(agentId, provider, nonce, block.timestamp, sig);
    }

    function testFuzz_signatureOfAnotherLengthIsRefused(bytes calldata signature) public {
        vm.assume(signature.length != 65);
        vm.prank(owner);
        vm.expectRevert(IEngagementRegistry.InvalidSignature.selector);
        registry.setProvider(agentId, provider, 1, block.timestamp, signature);
    }

    function testFuzz_highSIsRefused(uint256 key, uint256 nonce) public {
        key = bound(key, 1, SECP256K1_ORDER - 1);
        address named = vm.addr(key);
        vm.assume(named != owner);
        bytes32 digest = keccak256(
            abi.encodePacked(
                "\x19\x01", registry.DOMAIN_SEPARATOR(), _providerHash(agentId, named, owner, nonce, block.timestamp)
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        bytes32 highS = bytes32(SECP256K1_ORDER - uint256(s));
        uint8 flipped = v == 27 ? 28 : 27;
        assertEq(ecrecover(digest, flipped, r, highS), named);

        vm.prank(owner);
        vm.expectRevert(IEngagementRegistry.InvalidSignature.selector);
        registry.setProvider(agentId, named, nonce, block.timestamp, abi.encodePacked(r, highS, flipped));
    }

    function testFuzz_vOtherThan27Or28IsRefused(uint8 v, uint256 nonce) public {
        vm.assume(v != 27 && v != 28);
        bytes32 digest = keccak256(
            abi.encodePacked(
                "\x19\x01", registry.DOMAIN_SEPARATOR(), _providerHash(agentId, provider, owner, nonce, block.timestamp)
            )
        );
        (, bytes32 r, bytes32 s) = vm.sign(providerKey, digest);
        vm.prank(owner);
        vm.expectRevert(IEngagementRegistry.InvalidSignature.selector);
        registry.setProvider(agentId, provider, nonce, block.timestamp, abi.encodePacked(r, s, v));
    }

    function testFuzz_randomSignatureIsRefused(bytes32 r, bytes32 s, uint8 v) public {
        vm.prank(owner);
        vm.expectRevert(IEngagementRegistry.InvalidSignature.selector);
        registry.setProvider(agentId, provider, 1, block.timestamp, abi.encodePacked(r, s, v));
    }

    function testFuzz_providerConsentForAnythingElseIsRefused(uint8 field, uint256 salt) public {
        field = uint8(bound(field, 0, 8));
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 domain = registry.DOMAIN_SEPARATOR();
        bytes32 typehash = registry.PROVIDER_TYPEHASH();
        uint256 id = agentId;
        address named = provider;
        address agentOwner = owner;
        uint256 nonce = 1;
        uint256 signedDeadline = deadline;
        if (field == 0) {
            vm.assume(salt != block.chainid);
            domain = _domain("1", salt, address(registry));
        } else if (field == 1) {
            vm.assume(address(uint160(salt)) != address(registry));
            domain = _domain("1", block.chainid, address(uint160(salt)));
        } else if (field == 2) {
            domain = _domain("2", block.chainid, address(registry));
        } else if (field == 3) {
            typehash = registry.ENGAGEMENT_TYPEHASH();
        } else if (field == 4) {
            vm.assume(salt != agentId);
            id = salt;
        } else if (field == 5) {
            vm.assume(address(uint160(salt)) != owner);
            agentOwner = address(uint160(salt));
        } else if (field == 6) {
            vm.assume(salt != nonce);
            nonce = salt;
        } else if (field == 7) {
            vm.assume(salt != deadline);
            signedDeadline = salt;
        } else {
            vm.assume(address(uint160(salt)) != provider);
            named = address(uint160(salt));
        }
        bytes memory sig =
            _sign(providerKey, domain, keccak256(abi.encode(typehash, id, named, agentOwner, nonce, signedDeadline)));

        vm.prank(owner);
        vm.expectRevert(IEngagementRegistry.InvalidSignature.selector);
        registry.setProvider(agentId, provider, 1, deadline, sig);
    }

    function testFuzz_contractProviderMustReturnTheMagicValue(bytes calldata answer) public {
        RawSigner signer = new RawSigner();
        signer.setAnswer(answer);
        bool accepted = answer.length >= 32 && bytes32(answer[0:32]) == bytes32(MAGIC);
        vm.prank(owner);
        if (!accepted) vm.expectRevert(IEngagementRegistry.InvalidSignature.selector);
        registry.setProvider(agentId, address(signer), 1, block.timestamp, "");
        assertEq(registry.nonceUsed(address(signer), 1), accepted);
    }

    function testFuzz_contractAnswerShorterThanAWordIsRefused(uint8 length) public {
        length = uint8(bound(length, 0, 31));
        RawSigner signer = new RawSigner();
        bytes memory word = abi.encode(MAGIC);
        bytes memory answer = new bytes(length);
        for (uint256 i = 0; i < length; i++) {
            answer[i] = word[i];
        }
        signer.setAnswer(answer);
        vm.prank(owner);
        vm.expectRevert(IEngagementRegistry.InvalidSignature.selector);
        registry.setProvider(agentId, address(signer), 1, block.timestamp, "");
    }

    function testFuzz_contractAnswerOtherThanTheMagicWordIsRefused(bytes32 word) public {
        vm.assume(word != bytes32(MAGIC));
        RawSigner signer = new RawSigner();
        signer.setAnswer(abi.encode(word));
        vm.prank(owner);
        vm.expectRevert(IEngagementRegistry.InvalidSignature.selector);
        registry.setProvider(agentId, address(signer), 1, block.timestamp, "");
    }

    function testFuzz_contractAnswerWithTheMagicWordFirstIsAccepted(bytes calldata tail) public {
        RawSigner signer = new RawSigner();
        signer.setAnswer(abi.encodePacked(bytes32(MAGIC), tail));
        vm.prank(owner);
        registry.setProvider(agentId, address(signer), 1, block.timestamp, "");
        assertEq(registry.providerOf(agentId), address(signer));
    }

    function testFuzz_whoMayUnsetTheProvider(uint8 role) public {
        _nameProvider();
        address caller = _actor(role);
        vm.prank(caller);
        if (caller == client || caller == stranger) {
            vm.expectRevert(IEngagementRegistry.NotAuthorized.selector);
            registry.unsetProvider(agentId);
            return;
        }
        vm.expectEmit(true, true, true, true);
        emit IEngagementRegistry.ProviderUnset(agentId, provider, caller);
        registry.unsetProvider(agentId);
        assertEq(registry.providerOf(agentId), address(0));
    }

    function testFuzz_afterATransferTheProviderOrTheNewOwnerMayUnset(address newOwner, bool byProvider) public {
        vm.assume(newOwner != address(0) && newOwner != owner && newOwner != provider);
        _nameProvider();
        identity.transfer(agentId, newOwner);
        assertEq(registry.providerOf(agentId), address(0));

        vm.prank(owner);
        vm.expectRevert(IEngagementRegistry.NotAuthorized.selector);
        registry.unsetProvider(agentId);

        vm.prank(byProvider ? provider : newOwner);
        registry.unsetProvider(agentId);
        identity.transfer(agentId, owner);
        assertEq(registry.providerOf(agentId), address(0));
    }

    function testFuzz_providerOfIsZeroWhileTheOwnerDiffers(address newOwner) public {
        vm.assume(newOwner != address(0) && newOwner != owner);
        _nameProvider();
        identity.transfer(agentId, newOwner);
        assertEq(registry.providerOf(agentId), address(0));
    }

    function testFuzz_unknownAgentsHaveNoRecords(uint256 id, address who, uint64 t) public {
        vm.assume(id != agentId);
        assertEq(registry.providerOf(id), address(0));
        _assertNoRuntime(id);
        assertEq(registry.getAgentEngagements(id).length, 0);
        assertEq(registry.getClientEngagements(who).length, 0);
        assertFalse(registry.isEngaged(id, who, t));
        assertEq(registry.bindingOf(id), keccak256(abi.encode(block.chainid, address(identity), id, address(0))));

        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(IdentityRegistry.ERC721NonexistentToken.selector, id));
        registry.setProvider(id, owner, 0, 0, "");
    }

    function testFuzz_termRules(uint64 start, uint64 end) public {
        _nameProvider();
        uint64 nowTime = uint64(block.timestamp);
        uint64 from = start == 0 ? nowTime : start;
        bytes memory sig = _clientSig(start, end, bytes32("terms"), 1, block.timestamp);
        vm.prank(provider);
        if (from < nowTime || (end != 0 && end <= from)) {
            vm.expectRevert(IEngagementRegistry.InvalidTerm.selector);
            registry.openEngagement(agentId, client, start, end, "", bytes32("terms"), 1, block.timestamp, sig);
            assertFalse(registry.nonceUsed(client, 1));
            return;
        }
        uint256 id = registry.openEngagement(agentId, client, start, end, "", bytes32("terms"), 1, block.timestamp, sig);

        IEngagementRegistry.Engagement memory e = registry.getEngagement(id);
        assertEq(e.start, from);
        assertEq(e.end, end);
        assertEq(e.openedAt, nowTime);
        assertGe(e.start, e.openedAt);
        assertTrue(registry.isEngaged(agentId, client, from));
        if (from > 0) assertFalse(registry.isEngaged(agentId, client, from - 1));
        if (end != 0) assertFalse(registry.isEngaged(agentId, client, end));
    }

    function testFuzz_termRulesNearNow(int256 startOffset, int256 length, bool zeroStart, bool zeroEnd) public {
        _nameProvider();
        startOffset = bound(startOffset, -2 days, 30 days);
        length = bound(length, -2 days, 365 days);
        uint64 nowTime = uint64(block.timestamp);
        uint64 start = zeroStart ? 0 : uint64(int64(nowTime) + int64(startOffset));
        uint64 from = zeroStart ? nowTime : start;
        uint64 end = zeroEnd ? 0 : uint64(int64(from) + int64(length));
        bool valid = from >= nowTime && (end == 0 || end > from);

        bytes memory sig = _clientSig(start, end, bytes32("terms"), 1, block.timestamp);
        vm.prank(provider);
        if (!valid) vm.expectRevert(IEngagementRegistry.InvalidTerm.selector);
        registry.openEngagement(agentId, client, start, end, "", bytes32("terms"), 1, block.timestamp, sig);
        assertEq(registry.getAgentEngagements(agentId).length, valid ? 1 : 0);
    }

    function testFuzz_onlyTheProviderOpens(address caller) public {
        vm.assume(caller != provider);
        _nameProvider();
        bytes memory sig = _clientSig(0, 0, bytes32(0), 1, block.timestamp);
        vm.prank(caller);
        vm.expectRevert(IEngagementRegistry.NotAuthorized.selector);
        registry.openEngagement(agentId, client, 0, 0, "", bytes32(0), 1, block.timestamp, sig);
    }

    function testFuzz_noEngagementWithoutACurrentProvider(address caller, bool transferred) public {
        if (transferred) {
            _nameProvider();
            identity.transfer(agentId, stranger);
        }
        bytes memory sig = _clientSig(0, 0, bytes32(0), 1, block.timestamp);
        vm.prank(caller);
        vm.expectRevert(IEngagementRegistry.NoProvider.selector);
        registry.openEngagement(agentId, client, 0, 0, "", bytes32(0), 1, block.timestamp, sig);
    }

    function testFuzz_zeroClientIsRefused(uint256 nonce, bytes calldata signature) public {
        _nameProvider();
        vm.prank(provider);
        vm.expectRevert(IEngagementRegistry.ZeroAddress.selector);
        registry.openEngagement(agentId, address(0), 0, 0, "", bytes32(0), nonce, block.timestamp, signature);
    }

    function testFuzz_clientConsentForAnythingElseIsRefused(uint8 field, uint256 salt) public {
        _nameProvider();
        field = uint8(bound(field, 0, 10));
        uint64 start = uint64(block.timestamp + 1 days);
        uint64 end = uint64(block.timestamp + 30 days);
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 domain = registry.DOMAIN_SEPARATOR();
        bytes memory encoded = abi.encode(
            registry.ENGAGEMENT_TYPEHASH(), agentId, client, provider, start, end, bytes32("terms"), 1, deadline
        );
        if (field == 0) {
            vm.assume(salt != block.chainid);
            domain = _domain("1", salt, address(registry));
        } else if (field == 1) {
            vm.assume(address(uint160(salt)) != address(registry));
            domain = _domain("1", block.chainid, address(uint160(salt)));
        } else {
            uint256 word = field - 2;
            bytes32 original;
            assembly {
                original := mload(add(add(encoded, 32), mul(word, 32)))
            }
            bytes32 replacement = bytes32(salt);
            if (word == 0) replacement = registry.PROVIDER_TYPEHASH();
            if (word == 2 || word == 3) replacement = bytes32(uint256(uint160(salt)));
            if (word == 4 || word == 5) replacement = bytes32(uint256(uint64(salt)));
            vm.assume(replacement != original);
            assembly {
                mstore(add(add(encoded, 32), mul(word, 32)), replacement)
            }
        }
        bytes memory sig = _sign(clientKey, domain, keccak256(encoded));

        vm.prank(provider);
        vm.expectRevert(IEngagementRegistry.InvalidSignature.selector);
        registry.openEngagement(agentId, client, start, end, "", bytes32("terms"), 1, deadline, sig);
    }

    function testFuzz_expiredClientSignatureIsRefused(uint256 deadline) public {
        _nameProvider();
        deadline = bound(deadline, 0, block.timestamp - 1);
        bytes memory sig = _clientSig(0, 0, bytes32(0), 1, deadline);
        vm.prank(provider);
        vm.expectRevert(IEngagementRegistry.SignatureExpired.selector);
        registry.openEngagement(agentId, client, 0, 0, "", bytes32(0), 1, deadline, sig);
    }

    function testFuzz_clientSignatureOpensOneEngagement(uint256 nonce, uint32 later) public {
        _nameProvider();
        bytes memory sig = _clientSig(0, 0, bytes32(0), nonce, type(uint256).max);
        vm.prank(provider);
        registry.openEngagement(agentId, client, 0, 0, "", bytes32(0), nonce, type(uint256).max, sig);
        assertTrue(registry.nonceUsed(client, nonce));

        vm.warp(block.timestamp + later);
        vm.prank(provider);
        vm.expectRevert(IEngagementRegistry.NonceUsed.selector);
        registry.openEngagement(agentId, client, 0, 0, "", bytes32(0), nonce, type(uint256).max, sig);
    }

    function testFuzz_selfEngagementNeedsNoSignature(uint256 nonce, uint256 deadline, bytes calldata signature) public {
        _nameProvider();
        bool spent = registry.nonceUsed(provider, nonce);
        vm.prank(provider);
        uint256 id = registry.openEngagement(agentId, provider, 0, 0, "", bytes32(0), nonce, deadline, signature);
        assertEq(registry.getEngagement(id).client, provider);
        assertEq(registry.nonceUsed(provider, nonce), spent);
    }

    function testFuzz_contractClientMustReturnTheMagicValue(bytes calldata answer) public {
        _nameProvider();
        RawSigner signer = new RawSigner();
        signer.setAnswer(answer);
        bool accepted = answer.length >= 32 && bytes32(answer[0:32]) == bytes32(MAGIC);
        vm.prank(provider);
        if (!accepted) vm.expectRevert(IEngagementRegistry.InvalidSignature.selector);
        registry.openEngagement(agentId, address(signer), 0, 0, "", bytes32(0), 1, block.timestamp, "");
        assertEq(registry.getClientEngagements(address(signer)).length, accepted ? 1 : 0);
    }

    function testFuzz_idsAreAssignedInOrder(uint8 count, uint256 seed) public {
        _nameProvider();
        count = uint8(bound(count, 1, 24));
        KeySigner wallet = new KeySigner(client);
        for (uint256 i = 1; i <= count; i++) {
            uint256 pick = uint256(keccak256(abi.encode(seed, i))) % 3;
            address who = pick == 0 ? client : pick == 1 ? address(wallet) : provider;
            bytes memory sig = _sign(
                clientKey, registry.DOMAIN_SEPARATOR(), _engagementHash(who, 0, 0, bytes32(i), i, block.timestamp)
            );
            vm.prank(provider);
            assertEq(registry.openEngagement(agentId, who, 0, 0, "", bytes32(i), i, block.timestamp, sig), i);
        }
        uint256[] memory ids = registry.getAgentEngagements(agentId);
        assertEq(ids.length, count);
        for (uint256 i = 0; i < count; i++) {
            assertEq(ids[i], i + 1);
            assertEq(registry.getEngagement(ids[i]).termsHash, bytes32(i + 1));
        }
        assertEq(
            registry.getClientEngagements(client).length + registry.getClientEngagements(address(wallet)).length
                + registry.getClientEngagements(provider).length,
            count
        );
        vm.expectRevert(IEngagementRegistry.UnknownEngagement.selector);
        registry.getEngagement(uint256(count) + 1);
    }

    function testFuzz_termsURIIsEmittedAsGiven(string calldata termsURI, bytes32 termsHash) public {
        _nameProvider();
        bytes memory sig = _clientSig(0, 0, termsHash, 1, block.timestamp);
        vm.expectEmit(true, true, true, true);
        emit IEngagementRegistry.EngagementOpened(
            1, agentId, client, provider, uint64(block.timestamp), 0, termsURI, termsHash
        );
        vm.prank(provider);
        registry.openEngagement(agentId, client, 0, 0, termsURI, termsHash, 1, block.timestamp, sig);
        assertEq(registry.getEngagement(1).termsHash, termsHash);
    }

    function testFuzz_whoMayEnd(uint8 role) public {
        _nameProvider();
        uint256 id = _open(0, 0, 1);
        vm.warp(block.timestamp + 1);
        address caller = _actor(role);
        vm.prank(caller);
        if (caller == stranger) {
            vm.expectRevert(IEngagementRegistry.NotAuthorized.selector);
            registry.endEngagement(id);
            return;
        }
        vm.expectEmit(true, true, true, true);
        emit IEngagementRegistry.EngagementEnded(id, agentId, caller, uint64(block.timestamp));
        registry.endEngagement(id);
        assertEq(registry.getEngagement(id).end, block.timestamp);
    }

    function testFuzz_strangersCannotEnd(address caller) public {
        vm.assume(!_isPrivileged(caller));
        _nameProvider();
        uint256 id = _open(0, 0, 1);
        vm.prank(caller);
        vm.expectRevert(IEngagementRegistry.NotAuthorized.selector);
        registry.endEngagement(id);
    }

    function testFuzz_formerOwnerAndApprovedCannotEnd(address newOwner, bool formerOwner) public {
        vm.assume(newOwner != address(0) && !_isPrivileged(newOwner));
        _nameProvider();
        uint256 id = _open(0, 0, 1);
        identity.transfer(agentId, newOwner);
        vm.prank(formerOwner ? owner : approved);
        vm.expectRevert(IEngagementRegistry.NotAuthorized.selector);
        registry.endEngagement(id);
    }

    function testFuzz_endingOnlyShortens(uint32 startDelay, uint32 length, bool openEnded, uint32 wait) public {
        _nameProvider();
        uint64 nowTime = uint64(block.timestamp);
        uint64 start = startDelay == 0 ? 0 : nowTime + startDelay;
        uint64 from = start == 0 ? nowTime : start;
        uint64 end = openEnded ? 0 : from + uint64(bound(length, 1, type(uint32).max));
        uint256 id = _open(start, end, 1);

        vm.warp(block.timestamp + wait);
        nowTime = uint64(block.timestamp);
        vm.prank(client);
        if (end != 0 && end <= nowTime) {
            vm.expectRevert(IEngagementRegistry.AlreadyEnded.selector);
            registry.endEngagement(id);
            return;
        }
        registry.endEngagement(id);

        uint64 ended = registry.getEngagement(id).end;
        assertEq(ended, nowTime > from ? nowTime : from);
        if (end != 0) assertLe(ended, end);
        assertEq(registry.getEngagement(id).start, from);
        assertFalse(registry.isEngaged(agentId, client, ended));
        if (ended > from) assertTrue(registry.isEngaged(agentId, client, ended - 1));

        vm.warp(ended > nowTime ? ended : nowTime);
        vm.prank(provider);
        vm.expectRevert(IEngagementRegistry.AlreadyEnded.selector);
        registry.endEngagement(id);
    }

    function testFuzz_anEndedEngagementCannotBeEndedAgain(uint32 startDelay, uint32 firstWait, uint32 secondWait)
        public
    {
        _nameProvider();
        uint256 id = _open(startDelay == 0 ? 0 : uint64(block.timestamp) + startDelay, 0, 1);
        vm.warp(block.timestamp + firstWait);
        vm.prank(client);
        registry.endEngagement(id);
        uint64 ended = registry.getEngagement(id).end;

        vm.warp(block.timestamp + secondWait);
        vm.prank(provider);
        vm.expectRevert(IEngagementRegistry.AlreadyEnded.selector);
        registry.endEngagement(id);
        assertEq(registry.getEngagement(id).end, ended);
    }

    function testFuzz_anyProviderWriteRetiresTheEvidence(uint8 role, bool unset) public {
        _nameProvider();
        vm.prank(provider);
        registry.setRuntime(agentId, "tdx", bytes32("code"), "", bytes32("quote"));
        address caller = _actor(uint8(bound(role, OWNER, PROVIDER)));
        if (unset) {
            vm.prank(caller);
            registry.unsetProvider(agentId);
        } else if (caller == provider) {
            bytes memory sig = _providerSig(1, block.timestamp);
            vm.prank(owner);
            registry.setProvider(agentId, provider, 1, block.timestamp, sig);
        } else {
            vm.prank(caller);
            registry.setProvider(agentId, caller, 0, 0, "");
        }
        _assertNoRuntime(agentId);
    }

    function testFuzz_unknownEngagementReverts(uint256 id, uint8 role) public {
        _nameProvider();
        _open(0, 0, 1);
        vm.assume(id != 1);
        vm.expectRevert(IEngagementRegistry.UnknownEngagement.selector);
        registry.getEngagement(id);
        vm.prank(_actor(role));
        vm.expectRevert(IEngagementRegistry.UnknownEngagement.selector);
        registry.endEngagement(id);
    }

    function testFuzz_isEngagedFollowsTheDefinition(
        uint32 startDelay,
        uint32 length,
        bool openEnded,
        uint64 t,
        address other
    ) public {
        vm.assume(other != client);
        _nameProvider();
        uint64 from = uint64(block.timestamp) + startDelay;
        uint64 end = openEnded ? 0 : from + uint64(bound(length, 1, type(uint32).max));
        _open(startDelay == 0 ? 0 : from, end, 1);
        assertEq(registry.isEngaged(agentId, client, t), from <= t && (end == 0 || t < end));
        assertFalse(registry.isEngaged(agentId, other, t));
        assertFalse(registry.isEngaged(agentId + 1, client, t));
    }

    function testFuzz_bindingCommitsToTheChainTheAgentAndTheWallet(uint64 chainId, uint256 id, address wallet) public {
        vm.chainId(chainId);
        identity.setAgentWallet(id, wallet);
        assertEq(registry.bindingOf(id), keccak256(abi.encode(uint256(chainId), address(identity), id, wallet)));
    }

    function testFuzz_onlyTheProviderRecordsEvidence(uint8 role) public {
        _nameProvider();
        address caller = _actor(role);
        vm.prank(caller);
        if (caller != provider) vm.expectRevert(IEngagementRegistry.NotAuthorized.selector);
        registry.setRuntime(agentId, "tdx", bytes32("code"), "", bytes32("quote"));
    }

    function testFuzz_evidenceIsStoredAsGiven(
        string calldata evidenceType,
        bytes32 measurement,
        string calldata evidenceURI,
        bytes32 evidenceHash,
        uint32 later
    ) public {
        _nameProvider();
        vm.warp(block.timestamp + later);
        bytes32 binding = registry.bindingOf(agentId);
        vm.expectEmit(true, true, true, true);
        emit IEngagementRegistry.RuntimeSet(
            agentId, provider, evidenceType, measurement, evidenceURI, evidenceHash, binding
        );
        vm.prank(provider);
        registry.setRuntime(agentId, evidenceType, measurement, evidenceURI, evidenceHash);

        (string memory kind, bytes32 storedMeasurement, bytes32 storedHash, bytes32 storedBinding, uint64 setAt) =
            registry.runtimeOf(agentId);
        assertEq(kind, evidenceType);
        assertEq(storedMeasurement, measurement);
        assertEq(storedHash, evidenceHash);
        assertEq(storedBinding, binding);
        assertEq(setAt, block.timestamp);
    }

    function testFuzz_anyOtherWalletRetiresTheEvidence(address wallet) public {
        vm.assume(wallet != owner);
        _nameProvider();
        vm.prank(provider);
        registry.setRuntime(agentId, "tdx", bytes32("code"), "", bytes32("quote"));
        identity.setAgentWallet(agentId, wallet);
        _assertNoRuntime(agentId);
        if (wallet == address(0)) {
            vm.prank(provider);
            vm.expectRevert(IEngagementRegistry.ZeroAddress.selector);
            registry.setRuntime(agentId, "tdx", bytes32("code"), "", bytes32("quote"));
        }
    }

    function testFuzz_anyOtherProviderRetiresTheEvidence(uint8 role) public {
        address next = _actor(uint8(bound(role, OWNER, OPERATOR)));
        _nameProvider();
        vm.prank(provider);
        registry.setRuntime(agentId, "tdx", bytes32("code"), "", bytes32("quote"));
        vm.prank(next);
        registry.setProvider(agentId, next, 0, 0, "");
        _assertNoRuntime(agentId);
    }

    function testFuzz_noncesStartUnused(address signer, uint256 nonce) public view {
        assertFalse(registry.nonceUsed(signer, nonce));
    }

    function testFuzz_domainSeparatorFollowsTheChain(uint64 chainId) public {
        vm.chainId(chainId);
        assertEq(registry.DOMAIN_SEPARATOR(), _domain("1", chainId, address(registry)));
    }

    function testFuzz_constructorBindsTheIdentityRegistry(address identityRegistry) public {
        if (identityRegistry == address(0)) vm.expectRevert(IEngagementRegistry.ZeroAddress.selector);
        EngagementRegistry deployed = new EngagementRegistry(identityRegistry);
        if (identityRegistry != address(0)) assertEq(deployed.getIdentityRegistry(), identityRegistry);
    }
}
