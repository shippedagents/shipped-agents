// SPDX-License-Identifier: CC0-1.0
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {EngagementRegistry} from "../src/EngagementRegistry.sol";
import {IEngagementRegistry} from "../src/IEngagementRegistry.sol";
import {IdentityRegistry} from "./mocks/IdentityRegistry.sol";
import {KeySigner} from "./mocks/Signers.sol";

/// @dev Drives the registry and the Identity Registry it reads with arbitrary sequences of calls. Every call's
///      outcome, success or the exact error, is predicted from a ghost copy of the registry's state first, and the
///      ghost copy is what the invariants compare the registry against.
contract RegistryHandler is Test {
    uint256 constant AGENTS = 3;
    uint256 constant NONCES = 12;
    uint256 constant KEYS = 5;

    struct ProviderRecord {
        address provider;
        address owner;
    }

    struct Runtime {
        address provider;
        bytes32 binding;
        uint64 setAt;
        bytes32 measurement;
        bytes32 evidenceHash;
        string evidenceType;
    }

    struct Consent {
        bool forProvider;
        uint256 agentId;
        address signer;
        address caller;
        uint64 start;
        uint64 end;
        bytes32 termsHash;
        uint256 nonce;
        uint256 deadline;
        bytes signature;
    }

    EngagementRegistry public immutable registry;
    IdentityRegistry public immutable identity;
    KeySigner public immutable wallet;
    address public immutable outsider = makeAddr("outsider");

    uint256[KEYS] internal keys;
    address[] internal parties;
    uint256[] internal agents;

    IEngagementRegistry.Engagement[] internal ghost;
    mapping(uint256 => ProviderRecord) public records;
    mapping(uint256 => Runtime) internal runtimes;
    mapping(address => mapping(uint256 => bool)) public spent;
    Consent[] internal consents;

    uint256 public replaysAccepted;
    uint256 public endsMovedLater;
    uint256 public etherAccepted;

    constructor(EngagementRegistry registry_, IdentityRegistry identity_) {
        registry = registry_;
        identity = identity_;
        for (uint256 i = 0; i < KEYS; i++) {
            keys[i] = uint256(keccak256(abi.encode("party", i))) % (SECP256K1_ORDER - 1) + 1;
            parties.push(vm.addr(keys[i]));
        }
        wallet = new KeySigner(parties[0]);
        parties.push(address(wallet));
        for (uint256 i = 0; i < AGENTS; i++) {
            agents.push(identity.register(parties[i]));
        }
    }

    function setProvider(uint256 agentSeed, uint256 callerSeed, uint256 providerSeed, uint256 sigSeed) external {
        uint256 agentId = _agent(agentSeed);
        address caller = _caller(agentId, callerSeed);
        address named = providerSeed % 7 == 6 ? caller : parties[providerSeed % parties.length];
        uint256 nonce = sigSeed % NONCES;
        sigSeed = uint256(keccak256(abi.encode(sigSeed)));
        uint256 deadline = _deadline(sigSeed >> 8);
        bytes32 structHash = keccak256(
            abi.encode(registry.PROVIDER_TYPEHASH(), agentId, named, identity.ownerOf(agentId), nonce, deadline)
        );
        (bytes memory signature, bool valid) = _signature(named, structHash, sigSeed >> 16);
        _setProvider(Consent(true, agentId, named, caller, 0, 0, 0, nonce, deadline, signature), valid);
    }

    function unsetProvider(uint256 agentSeed, uint256 callerSeed) external {
        uint256 agentId = _agent(agentSeed);
        address caller = _caller(agentId, callerSeed);
        ProviderRecord memory record = records[agentId];
        bytes4 expected;
        if (record.provider == address(0)) {
            expected = IEngagementRegistry.NoProvider.selector;
        } else if (caller != record.provider && !_mayManage(agentId, caller)) {
            expected = IEngagementRegistry.NotAuthorized.selector;
        }

        vm.prank(caller);
        try registry.unsetProvider(agentId) {
            assertEq(expected, bytes4(0), "unsetProvider should have reverted");
            delete records[agentId];
        } catch (bytes memory reason) {
            assertEq(bytes4(reason), expected, "unsetProvider reverted with the wrong error");
        }
    }

    function openEngagement(
        uint256 agentSeed,
        uint256 callerSeed,
        uint256 clientSeed,
        uint256 timeSeed,
        uint256 sigSeed
    ) external {
        Consent memory c;
        c.agentId = agentSeed % 4 == 0 ? _agent(agentSeed >> 2) : _agentWithProvider(agentSeed >> 2);
        address current = ghostProviderOf(c.agentId);
        c.caller = current != address(0) && callerSeed % 4 != 0 ? current : _caller(c.agentId, callerSeed >> 2);
        c.signer = clientSeed % 7 == 6 ? c.caller : parties[clientSeed % parties.length];
        (c.start, c.end) = _term(uint256(keccak256(abi.encode(timeSeed))));
        c.termsHash = keccak256(abi.encode(timeSeed));
        c.nonce = sigSeed % NONCES;
        sigSeed = uint256(keccak256(abi.encode(sigSeed)));
        c.deadline = _deadline(sigSeed >> 8);
        bytes32 structHash = keccak256(
            abi.encode(
                registry.ENGAGEMENT_TYPEHASH(),
                c.agentId,
                c.signer,
                c.caller,
                c.start,
                c.end,
                c.termsHash,
                c.nonce,
                c.deadline
            )
        );
        bool valid;
        (c.signature, valid) = _signature(c.signer, structHash, sigSeed >> 16);
        _open(c, valid);
    }

    function endEngagement(uint256 idSeed, uint256 callerSeed) external {
        uint256 id = idSeed % 8 == 0 || ghost.length == 0
            ? (idSeed >> 3) % 2 * (ghost.length + 1)
            : 1 + (idSeed >> 3) % ghost.length;
        address caller;
        bytes4 expected;
        if (id == 0 || id > ghost.length) {
            caller = parties[callerSeed % parties.length];
            expected = IEngagementRegistry.UnknownEngagement.selector;
        } else {
            IEngagementRegistry.Engagement memory e = ghost[id - 1];
            caller = _ender(e, callerSeed);
            bool authorized = caller == e.client || caller == e.provider || caller == ghostProviderOf(e.agentId)
                || _mayManage(e.agentId, caller);
            if (!authorized) {
                expected = IEngagementRegistry.NotAuthorized.selector;
            } else if (e.end != 0 && (e.end <= block.timestamp || e.end == e.start)) {
                expected = IEngagementRegistry.AlreadyEnded.selector;
            }
        }

        vm.prank(caller);
        try registry.endEngagement(id) {
            assertEq(expected, bytes4(0), "endEngagement should have reverted");
            IEngagementRegistry.Engagement storage e = ghost[id - 1];
            uint64 end = uint64(block.timestamp) > e.start ? uint64(block.timestamp) : e.start;
            if (e.end != 0 && end > e.end) endsMovedLater++;
            e.end = end;
        } catch (bytes memory reason) {
            assertEq(bytes4(reason), expected, "endEngagement reverted with the wrong error");
        }
    }

    function setRuntime(uint256 agentSeed, uint256 callerSeed, uint256 evidenceSeed) external {
        uint256 agentId = _agentWithProvider(agentSeed);
        address current = ghostProviderOf(agentId);
        address caller = current != address(0) && callerSeed % 4 != 0 ? current : _caller(agentId, callerSeed >> 2);
        bytes4 expected;
        if (current == address(0)) expected = IEngagementRegistry.NoProvider.selector;
        else if (caller != current) expected = IEngagementRegistry.NotAuthorized.selector;
        else if (identity.getAgentWallet(agentId) == address(0)) expected = IEngagementRegistry.ZeroAddress.selector;
        string memory evidenceType = evidenceSeed % 2 == 0 ? "tdx" : "sev-snp";
        bytes32 measurement = keccak256(abi.encode("measurement", evidenceSeed));
        bytes32 evidenceHash = keccak256(abi.encode("evidence", evidenceSeed));

        vm.prank(caller);
        try registry.setRuntime(agentId, evidenceType, measurement, "ipfs://evidence", evidenceHash) {
            assertEq(expected, bytes4(0), "setRuntime should have reverted");
            runtimes[agentId] =
                Runtime(current, _binding(agentId), uint64(block.timestamp), measurement, evidenceHash, evidenceType);
        } catch (bytes memory reason) {
            assertEq(bytes4(reason), expected, "setRuntime reverted with the wrong error");
        }
    }

    function replay(uint256 seed) external {
        if (consents.length == 0) return;
        Consent memory c = consents[seed % consents.length];
        bool accepted = c.forProvider ? _setProvider(c, false) : _open(c, false) != 0;
        if (accepted) replaysAccepted++;
    }

    /// @dev Transfers, approves, re-wallets or changes the contract signer's answer. One action between them keeps
    ///      the world from changing so often that no provider record survives long enough to be used.
    function mutate(uint256 agentSeed, uint256 action, uint256 targetSeed) external {
        uint256 agentId = _agent(agentSeed);
        uint256 pick = targetSeed % (parties.length + 1);
        address target = pick == parties.length ? address(0) : parties[pick];
        action %= 6;
        if (action == 0) {
            identity.transfer(agentId, target == address(0) ? outsider : target);
        } else if (action == 1) {
            identity.approve(agentId, target);
        } else if (action == 2) {
            identity.setApprovalForAll(identity.ownerOf(agentId), parties[pick % parties.length], true);
        } else if (action == 3) {
            identity.setApprovalForAll(identity.ownerOf(agentId), parties[pick % parties.length], false);
        } else if (action == 4) {
            identity.setAgentWallet(agentId, target);
        } else {
            wallet.setAccepting(!wallet.accepting());
        }
    }

    function warp(uint256 seconds_) external {
        vm.warp(block.timestamp + bound(seconds_, 0, 3 days));
    }

    function sendEther(uint256 amount, bool withCall) external {
        amount = bound(amount, 1, 1 ether);
        vm.deal(address(this), amount);
        bytes memory data = withCall ? abi.encodeCall(registry.unsetProvider, (agents[0])) : bytes("");
        (bool ok,) = address(registry).call{value: amount}(data);
        if (ok) etherAccepted++;
    }

    function ghostCount() external view returns (uint256) {
        return ghost.length;
    }

    function ghostEngagement(uint256 id) external view returns (IEngagementRegistry.Engagement memory) {
        return ghost[id - 1];
    }

    function ghostRuntime(uint256 agentId) external view returns (Runtime memory) {
        return runtimes[agentId];
    }

    function agentList() external view returns (uint256[] memory) {
        return agents;
    }

    function clientList() external view returns (address[] memory list) {
        list = new address[](parties.length + 1);
        for (uint256 i = 0; i < parties.length; i++) {
            list[i] = parties[i];
        }
        list[parties.length] = outsider;
    }

    function nonceRange() external pure returns (uint256) {
        return NONCES;
    }

    function ghostProviderOf(uint256 agentId) public view returns (address) {
        ProviderRecord memory record = records[agentId];
        if (record.provider == address(0) || identity.ownerOf(agentId) != record.owner) return address(0);
        return record.provider;
    }

    function _setProvider(Consent memory c, bool valid) internal returns (bool accepted) {
        address agentOwner = identity.ownerOf(c.agentId);
        bytes4 expected;
        if (!_mayManage(c.agentId, c.caller)) {
            expected = IEngagementRegistry.NotAuthorized.selector;
        } else if (c.signer != c.caller) {
            expected = _consentError(c, valid);
        }

        vm.prank(c.caller);
        try registry.setProvider(c.agentId, c.signer, c.nonce, c.deadline, c.signature) {
            assertEq(expected, bytes4(0), "setProvider should have reverted");
            records[c.agentId] = ProviderRecord(c.signer, agentOwner);
            delete runtimes[c.agentId];
            if (c.signer != c.caller) _spend(c);
            accepted = true;
        } catch (bytes memory reason) {
            assertEq(bytes4(reason), expected, "setProvider reverted with the wrong error");
        }
    }

    function _open(Consent memory c, bool valid) internal returns (uint256 id) {
        address current = ghostProviderOf(c.agentId);
        uint64 from = c.start == 0 ? uint64(block.timestamp) : c.start;
        bytes4 expected;
        if (current == address(0)) expected = IEngagementRegistry.NoProvider.selector;
        else if (c.caller != current) expected = IEngagementRegistry.NotAuthorized.selector;
        else if (c.signer != c.caller) expected = _consentError(c, valid);
        if (expected == bytes4(0) && (from < block.timestamp || (c.end != 0 && c.end <= from))) {
            expected = IEngagementRegistry.InvalidTerm.selector;
        }

        vm.prank(c.caller);
        try registry.openEngagement(
            c.agentId, c.signer, c.start, c.end, "ipfs://terms", c.termsHash, c.nonce, c.deadline, c.signature
        ) returns (
            uint256 opened
        ) {
            assertEq(expected, bytes4(0), "openEngagement should have reverted");
            assertEq(opened, ghost.length + 1, "engagement id out of sequence");
            ghost.push(
                IEngagementRegistry.Engagement({
                    agentId: c.agentId,
                    client: c.signer,
                    provider: c.caller,
                    start: from,
                    end: c.end,
                    openedAt: uint64(block.timestamp),
                    termsHash: c.termsHash
                })
            );
            if (c.signer != c.caller) _spend(c);
            id = opened;
        } catch (bytes memory reason) {
            assertEq(bytes4(reason), expected, "openEngagement reverted with the wrong error");
        }
    }

    function _consentError(Consent memory c, bool valid) internal view returns (bytes4) {
        if (block.timestamp > c.deadline) return IEngagementRegistry.SignatureExpired.selector;
        if (spent[c.signer][c.nonce]) return IEngagementRegistry.NonceUsed.selector;
        if (!valid) return IEngagementRegistry.InvalidSignature.selector;
        return bytes4(0);
    }

    function _spend(Consent memory c) internal {
        spent[c.signer][c.nonce] = true;
        consents.push(c);
    }

    /// @dev One signature in ten is by the wrong key, one has a high s and one is the wrong length. The contract
    ///      signer checks its key with bare ecrecover, so it accepts a high s, and it refuses everything while its
    ///      answer is flipped off.
    function _signature(address signer, bytes32 structHash, uint256 seed)
        internal
        view
        returns (bytes memory signature, bool valid)
    {
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", registry.DOMAIN_SEPARATOR(), structHash));
        (bool known, uint256 index) = _keyIndex(signer);
        if (!known) return (hex"", false);
        bool contractSigner = signer == address(wallet);
        uint256 mode = seed % 10;
        uint256 key = mode == 0 ? keys[(index + 1) % KEYS] : keys[index];
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        if (mode == 1) {
            s = bytes32(SECP256K1_ORDER - uint256(s));
            v = v == 27 ? 28 : 27;
        }
        if (mode == 2) return (abi.encodePacked(r, s), false);
        signature = abi.encodePacked(r, s, v);
        valid = mode != 0 && (contractSigner ? wallet.accepting() : mode != 1);
    }

    function _keyIndex(address signer) internal view returns (bool, uint256) {
        if (signer == address(wallet)) return (true, 0);
        for (uint256 i = 0; i < KEYS; i++) {
            if (parties[i] == signer) return (true, i);
        }
        return (false, 0);
    }

    function _agent(uint256 seed) internal view returns (uint256) {
        return agents[seed % AGENTS];
    }

    function _agentWithProvider(uint256 seed) internal view returns (uint256) {
        for (uint256 i = 0; i < AGENTS; i++) {
            uint256 agentId = agents[(seed % AGENTS + i) % AGENTS];
            if (ghostProviderOf(agentId) != address(0)) return agentId;
        }
        return _agent(seed);
    }

    function _caller(uint256 agentId, uint256 seed) internal view returns (address) {
        uint256 pick = seed % 8;
        if (pick < 4) return identity.ownerOf(agentId);
        if (pick == 4 && identity.getApproved(agentId) != address(0)) return identity.getApproved(agentId);
        if (pick == 5 && ghostProviderOf(agentId) != address(0)) return ghostProviderOf(agentId);
        uint256 other = (seed >> 8) % (parties.length + 1);
        return other == parties.length ? outsider : parties[other];
    }

    function _ender(IEngagementRegistry.Engagement memory e, uint256 seed) internal view returns (address) {
        uint256 pick = seed % 7;
        if (pick == 0) return e.client;
        if (pick == 1) return e.provider;
        if (pick == 2 && ghostProviderOf(e.agentId) != address(0)) return ghostProviderOf(e.agentId);
        if (pick == 3) return identity.ownerOf(e.agentId);
        return _caller(e.agentId, seed >> 3);
    }

    function _deadline(uint256 seed) internal view returns (uint256) {
        if (seed % 8 == 0) return block.timestamp - 1;
        return block.timestamp + seed % 3 days;
    }

    function _term(uint256 seed) internal view returns (uint64 start, uint64 end) {
        uint64 nowTime = uint64(block.timestamp);
        uint256 startMode = seed % 6;
        if (startMode == 2) start = nowTime;
        else if (startMode == 3 || startMode == 4) start = nowTime + 1 + uint64((seed >> 8) % 30 days);
        else if (startMode == 5) start = nowTime - 1 - uint64((seed >> 8) % 1 days);
        uint64 from = start == 0 ? nowTime : start;
        uint256 endMode = (seed >> 64) % 6;
        if (endMode == 2 || endMode == 3) end = from + 1 + uint64((seed >> 128) % 60 days);
        else if (endMode == 4) end = from;
        else if (endMode == 5) end = from - 1;
    }

    function _mayManage(uint256 agentId, address account) internal view returns (bool) {
        address agentOwner = identity.ownerOf(agentId);
        return account == agentOwner || identity.getApproved(agentId) == account
            || identity.isApprovedForAll(agentOwner, account);
    }

    function _binding(uint256 agentId) internal view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(identity), agentId, identity.getAgentWallet(agentId)));
    }
}

contract EngagementRegistryInvariantTest is Test {
    IdentityRegistry identity;
    EngagementRegistry registry;
    RegistryHandler handler;

    function setUp() public {
        vm.warp(1_800_000_000);
        identity = new IdentityRegistry();
        registry = new EngagementRegistry(address(identity));
        handler = new RegistryHandler(registry, identity);

        // A selector listed more than once is called that many times as often.
        bytes4[] memory selectors = new bytes4[](13);
        selectors[0] = RegistryHandler.setProvider.selector;
        selectors[1] = RegistryHandler.setProvider.selector;
        selectors[2] = RegistryHandler.unsetProvider.selector;
        selectors[3] = RegistryHandler.openEngagement.selector;
        selectors[4] = RegistryHandler.openEngagement.selector;
        selectors[5] = RegistryHandler.openEngagement.selector;
        selectors[6] = RegistryHandler.endEngagement.selector;
        selectors[7] = RegistryHandler.endEngagement.selector;
        selectors[8] = RegistryHandler.setRuntime.selector;
        selectors[9] = RegistryHandler.replay.selector;
        selectors[10] = RegistryHandler.mutate.selector;
        selectors[11] = RegistryHandler.warp.selector;
        selectors[12] = RegistryHandler.sendEther.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
        targetContract(address(handler));
    }

    function invariant_idsAreSequentialAndNeverReused() public view {
        uint256 count = handler.ghostCount();
        for (uint256 id = 1; id <= count; id++) {
            assertEq(registry.getEngagement(id).client, handler.ghostEngagement(id).client);
        }
        _assertUnknown(0);
        _assertUnknown(count + 1);

        uint256 listed;
        uint256[] memory agents = handler.agentList();
        for (uint256 i = 0; i < agents.length; i++) {
            uint256[] memory ids = registry.getAgentEngagements(agents[i]);
            for (uint256 j = 0; j < ids.length; j++) {
                if (j > 0) assertGt(ids[j], ids[j - 1]);
                assertEq(handler.ghostEngagement(ids[j]).agentId, agents[i]);
            }
            listed += ids.length;
        }
        assertEq(listed, count);

        listed = 0;
        address[] memory clients = handler.clientList();
        for (uint256 i = 0; i < clients.length; i++) {
            uint256[] memory ids = registry.getClientEngagements(clients[i]);
            for (uint256 j = 0; j < ids.length; j++) {
                if (j > 0) assertGt(ids[j], ids[j - 1]);
                assertEq(handler.ghostEngagement(ids[j]).client, clients[i]);
            }
            listed += ids.length;
        }
        assertEq(listed, count);
    }

    function invariant_engagementsKeepEveryFieldButAnEarlierEnd() public view {
        uint256 count = handler.ghostCount();
        for (uint256 id = 1; id <= count; id++) {
            IEngagementRegistry.Engagement memory stored = registry.getEngagement(id);
            IEngagementRegistry.Engagement memory expected = handler.ghostEngagement(id);
            assertEq(stored.agentId, expected.agentId);
            assertEq(stored.client, expected.client);
            assertEq(stored.provider, expected.provider);
            assertEq(stored.start, expected.start);
            assertEq(stored.openedAt, expected.openedAt);
            assertEq(stored.termsHash, expected.termsHash);
            assertEq(stored.end, expected.end);
            assertGe(stored.start, stored.openedAt);
            assertTrue(stored.end == 0 || stored.end >= stored.start);
        }
        assertEq(handler.endsMovedLater(), 0);
    }

    function invariant_spentNoncesAreNeverAcceptedAgain() public view {
        assertEq(handler.replaysAccepted(), 0);
        address[] memory signers = handler.clientList();
        for (uint256 i = 0; i < signers.length; i++) {
            for (uint256 nonce = 0; nonce < handler.nonceRange(); nonce++) {
                assertEq(registry.nonceUsed(signers[i], nonce), handler.spent(signers[i], nonce));
            }
        }
    }

    function invariant_providerOfFollowsTheStoredOwner() public view {
        uint256[] memory agents = handler.agentList();
        for (uint256 i = 0; i < agents.length; i++) {
            (address provider, address storedOwner) = handler.records(agents[i]);
            address current = registry.providerOf(agents[i]);
            if (identity.ownerOf(agents[i]) != storedOwner) assertEq(current, address(0));
            else assertEq(current, provider);
        }
    }

    function invariant_runtimeOfIsRetiredWhenTheProviderOrWalletDiffers() public view {
        uint256[] memory agents = handler.agentList();
        for (uint256 i = 0; i < agents.length; i++) {
            RegistryHandler.Runtime memory recorded = handler.ghostRuntime(agents[i]);
            bytes32 binding = registry.bindingOf(agents[i]);
            bool current = recorded.setAt != 0 && recorded.provider == registry.providerOf(agents[i])
                && recorded.binding == binding;
            (string memory evidenceType, bytes32 measurement, bytes32 evidenceHash, bytes32 stored, uint64 setAt) =
                registry.runtimeOf(agents[i]);
            if (!current) {
                assertEq(bytes(evidenceType).length, 0);
                assertEq(measurement, bytes32(0));
                assertEq(evidenceHash, bytes32(0));
                assertEq(stored, bytes32(0));
                assertEq(setAt, 0);
                continue;
            }
            assertEq(evidenceType, recorded.evidenceType);
            assertEq(measurement, recorded.measurement);
            assertEq(evidenceHash, recorded.evidenceHash);
            assertEq(stored, binding);
            assertEq(setAt, recorded.setAt);
        }
    }

    function invariant_isEngagedAgreesWithABruteForceScan() public view {
        IEngagementRegistry.Engagement[] memory all = new IEngagementRegistry.Engagement[](handler.ghostCount());
        uint64[] memory times = new uint64[](all.length * 4 + 3);
        times[0] = 0;
        times[1] = uint64(block.timestamp);
        times[2] = type(uint64).max;
        for (uint256 i = 0; i < all.length; i++) {
            all[i] = handler.ghostEngagement(i + 1);
            times[i * 4 + 3] = all[i].start;
            times[i * 4 + 4] = all[i].start - 1;
            times[i * 4 + 5] = all[i].end;
            times[i * 4 + 6] = all[i].end == 0 ? all[i].start + 1 : all[i].end - 1;
        }
        uint256[] memory agents = handler.agentList();
        address[] memory clients = handler.clientList();
        for (uint256 a = 0; a < agents.length; a++) {
            for (uint256 c = 0; c < clients.length; c++) {
                for (uint256 t = 0; t < times.length; t++) {
                    assertEq(
                        registry.isEngaged(agents[a], clients[c], times[t]),
                        _engaged(all, agents[a], clients[c], times[t])
                    );
                }
            }
        }
    }

    function invariant_registryHoldsNoEther() public view {
        assertEq(address(registry).balance, 0);
        assertEq(handler.etherAccepted(), 0);
    }

    function _engaged(IEngagementRegistry.Engagement[] memory all, uint256 agentId, address client, uint64 t)
        internal
        pure
        returns (bool)
    {
        for (uint256 i = 0; i < all.length; i++) {
            IEngagementRegistry.Engagement memory e = all[i];
            if (e.agentId == agentId && e.client == client && e.start <= t && (e.end == 0 || t < e.end)) return true;
        }
        return false;
    }

    function _assertUnknown(uint256 id) internal view {
        try registry.getEngagement(id) {
            revert("an unassigned engagement id answered");
        } catch (bytes memory reason) {
            assertEq(bytes4(reason), IEngagementRegistry.UnknownEngagement.selector);
        }
    }
}
