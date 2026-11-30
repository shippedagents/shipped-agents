// SPDX-License-Identifier: CC0-1.0
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {EngagementRegistry} from "../src/EngagementRegistry.sol";
import {IEngagementRegistry} from "../src/IEngagementRegistry.sol";
import {IdentityRegistry} from "./mocks/IdentityRegistry.sol";
import {KeySigner} from "./mocks/Signers.sol";

/// @dev Drives the registry and the Identity Registry it reads with arbitrary sequences of calls. Every call's
///      outcome, success with its event or the exact error, is predicted from a ghost copy of the registry's state
///      first, and the ghost copy is what the invariants compare the registry against. Three calls in four are clean:
///      built to succeed, so that a run builds up state worth checking. The fourth draws every input from its full
///      range, so that every error keeps coming up. The counters let the test require that each run did real work.
contract RegistryHandler is Test {
    uint256 constant AGENTS = 3;
    uint256 constant NONCES = 16;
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
    mapping(address => mapping(uint256 => bool)) internal spent;
    Consent[] internal consents;

    uint256 public replaysAccepted;
    uint256 public endsMovedLater;
    uint256 public etherAccepted;

    uint256 public providersNamed;
    uint256 public providersRemoved;
    uint256 public engagementsOpened;
    uint256 public engagementsEnded;
    uint256 public runtimesRecorded;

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
        // Every run starts with a signed provider and an open engagement on each agent, the contract signer as one of
        // the providers, so that every kind of call can succeed from the first one. The counters are reset below so
        // that they count the run's own calls.
        for (uint256 i = 0; i < AGENTS; i++) {
            address named = parties[AGENTS + i];
            uint256 deadline = block.timestamp + 1 days;
            (bytes memory signature,) = _signature(named, _providerHash(agents[i], named, 0, deadline), 0, true);
            _setProvider(Consent(true, agents[i], named, parties[i], 0, 0, 0, 0, deadline, signature), true);
            Consent memory c = Consent(
                false, agents[i], parties[(i + 1) % AGENTS], named, 0, 0, keccak256(abi.encode(i)), 0, deadline, ""
            );
            (c.signature,) = _signature(c.signer, _engagementHash(c), 0, true);
            _open(c, true);
        }
        delete providersNamed;
        delete engagementsOpened;
    }

    function setProvider(uint256 seed) external {
        seed = _mix(seed);
        bool clean = seed % 4 != 0;
        uint256 agentId = clean ? _agentWithoutProvider(seed >> 8) : _agent(seed >> 8);
        address caller = clean ? identity.ownerOf(agentId) : _caller(agentId, seed >> 16);
        address named = (seed >> 32) % 8 == 7 ? caller : parties[(seed >> 40) % parties.length];
        uint256 nonce = _nonce(named, seed >> 64, clean);
        uint256 deadline = _deadline(seed >> 96, clean);
        (bytes memory signature, bool valid) =
            _signature(named, _providerHash(agentId, named, nonce, deadline), seed >> 128, clean);
        _setProvider(Consent(true, agentId, named, caller, 0, 0, 0, nonce, deadline, signature), valid);
    }

    function unsetProvider(uint256 seed) external {
        seed = _mix(seed);
        uint256 agentId = _agent(seed);
        address caller = _caller(agentId, seed >> 8);
        ProviderRecord memory record = records[agentId];
        bytes4 expected;
        if (record.provider == address(0)) {
            expected = IEngagementRegistry.NoProvider.selector;
        } else if (caller != record.provider && !_mayManage(agentId, caller)) {
            expected = IEngagementRegistry.NotAuthorized.selector;
        }

        if (expected == bytes4(0)) {
            vm.expectEmit(address(registry));
            emit IEngagementRegistry.ProviderUnset(agentId, record.provider, caller);
        }
        vm.prank(caller);
        try registry.unsetProvider(agentId) {
            _accepted(expected, "unsetProvider");
            delete records[agentId];
            providersRemoved++;
        } catch (bytes memory reason) {
            _refused(reason, expected, "unsetProvider");
        }
    }

    function openEngagement(uint256 seed) external {
        seed = _mix(seed);
        bool clean = seed % 4 != 0;
        Consent memory c;
        c.agentId = clean ? _agentWithProvider(seed >> 8) : _agent(seed >> 8);
        address current = ghostProviderOf(c.agentId);
        c.caller = current != address(0) && (clean || (seed >> 16) % 2 == 0) ? current : _caller(c.agentId, seed >> 24);
        c.signer = (seed >> 32) % 8 == 7 ? c.caller : parties[(seed >> 40) % parties.length];
        (c.start, c.end) = _term(seed >> 64, clean);
        c.termsHash = keccak256(abi.encode(seed));
        c.nonce = _nonce(c.signer, seed >> 128, clean);
        c.deadline = _deadline(seed >> 160, clean);
        bool valid;
        (c.signature, valid) = _signature(c.signer, _engagementHash(c), seed >> 192, clean);
        _open(c, valid);
    }

    function endEngagement(uint256 seed) external {
        seed = _mix(seed);
        bool clean = seed % 4 != 0;
        uint256 id = _engagementId(seed >> 8, clean);
        address caller;
        bytes4 expected;
        uint64 end;
        if (id == 0 || id > ghost.length) {
            caller = parties[(seed >> 64) % parties.length];
            expected = IEngagementRegistry.UnknownEngagement.selector;
        } else {
            IEngagementRegistry.Engagement memory e = ghost[id - 1];
            caller = _ender(e, seed >> 64, clean);
            bool authorized = caller == e.client || caller == e.provider || caller == ghostProviderOf(e.agentId)
                || _mayManage(e.agentId, caller);
            if (!authorized) {
                expected = IEngagementRegistry.NotAuthorized.selector;
            } else if (!_endable(e)) {
                expected = IEngagementRegistry.AlreadyEnded.selector;
            }
            end = uint64(block.timestamp) > e.start ? uint64(block.timestamp) : e.start;
        }

        if (expected == bytes4(0)) {
            vm.expectEmit(address(registry));
            emit IEngagementRegistry.EngagementEnded(id, ghost[id - 1].agentId, caller, end);
        }
        vm.prank(caller);
        try registry.endEngagement(id) {
            _accepted(expected, "endEngagement");
            IEngagementRegistry.Engagement storage e = ghost[id - 1];
            // Read from the registry rather than the model, so that an end written later than the one before is seen.
            if (e.end != 0 && registry.getEngagement(id).end > e.end) endsMovedLater++;
            e.end = end;
            engagementsEnded++;
        } catch (bytes memory reason) {
            _refused(reason, expected, "endEngagement");
        }
    }

    function setRuntime(uint256 seed) external {
        seed = _mix(seed);
        bool clean = seed % 4 != 0;
        uint256 agentId = clean ? _agentWithProvider(seed >> 8) : _agent(seed >> 8);
        address current = ghostProviderOf(agentId);
        address caller =
            current != address(0) && (clean || (seed >> 16) % 2 == 0) ? current : _caller(agentId, seed >> 24);
        bytes4 expected;
        if (current == address(0)) expected = IEngagementRegistry.NoProvider.selector;
        else if (caller != current) expected = IEngagementRegistry.NotAuthorized.selector;
        else if (identity.getAgentWallet(agentId) == address(0)) expected = IEngagementRegistry.ZeroAddress.selector;
        string memory evidenceType = (seed >> 32) % 2 == 0 ? "tdx" : "sev-snp";
        bytes32 measurement = keccak256(abi.encode("measurement", seed));
        bytes32 evidenceHash = keccak256(abi.encode("evidence", seed));
        bytes32 binding = _binding(agentId);

        if (expected == bytes4(0)) {
            vm.expectEmit(address(registry));
            emit IEngagementRegistry.RuntimeSet(
                agentId, current, evidenceType, measurement, "ipfs://evidence", evidenceHash, binding
            );
        }
        vm.prank(caller);
        try registry.setRuntime(agentId, evidenceType, measurement, "ipfs://evidence", evidenceHash) {
            _accepted(expected, "setRuntime");
            runtimes[agentId] =
                Runtime(current, binding, uint64(block.timestamp), measurement, evidenceHash, evidenceType);
            runtimesRecorded++;
        } catch (bytes memory reason) {
            _refused(reason, expected, "setRuntime");
        }
    }

    function replay(uint256 seed) external {
        if (consents.length == 0) return;
        Consent memory c = consents[_mix(seed) % consents.length];
        bool accepted = c.forProvider ? _setProvider(c, false) : _open(c, false) != 0;
        if (accepted) replaysAccepted++;
    }

    /// @dev Transfers an agent, changes an approval, sets a new agent wallet or flips the contract signer's answer. The
    /// four share one handler function, so the world changes rarely enough for provider records to last until they are
    /// used.
    function mutate(uint256 seed) external {
        seed = _mix(seed);
        uint256 agentId = _agent(seed);
        uint256 pick = (seed >> 8) % (parties.length + 1);
        address target = pick == parties.length ? address(0) : parties[pick];
        uint256 action = (seed >> 16) % 6;
        if (action == 0) {
            address to = target == address(0) ? outsider : target;
            identity.transfer(agentId, to);
            // A transfer clears the agent's wallet; most new owners set one again.
            if ((seed >> 24) % 4 != 0) identity.setAgentWallet(agentId, to);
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
        vm.warp(block.timestamp + bound(seconds_, 0, 2 days));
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

    function ghostEngagements() external view returns (IEngagementRegistry.Engagement[] memory) {
        return ghost;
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

    function spentNonces(address signer) external view returns (bool[] memory list) {
        list = new bool[](NONCES);
        for (uint256 nonce = 0; nonce < NONCES; nonce++) {
            list[nonce] = spent[signer][nonce];
        }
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

        if (expected == bytes4(0)) {
            vm.expectEmit(address(registry));
            emit IEngagementRegistry.ProviderSet(c.agentId, c.signer, agentOwner);
        }
        vm.prank(c.caller);
        try registry.setProvider(c.agentId, c.signer, c.nonce, c.deadline, c.signature) {
            _accepted(expected, "setProvider");
            records[c.agentId] = ProviderRecord(c.signer, agentOwner);
            delete runtimes[c.agentId];
            if (c.signer != c.caller) _spend(c);
            providersNamed++;
            accepted = true;
        } catch (bytes memory reason) {
            _refused(reason, expected, "setProvider");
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

        if (expected == bytes4(0)) {
            vm.expectEmit(address(registry));
            emit IEngagementRegistry.EngagementOpened(
                ghost.length + 1, c.agentId, c.signer, c.caller, from, c.end, "ipfs://terms", c.termsHash
            );
        }
        vm.prank(c.caller);
        try registry.openEngagement(
            c.agentId, c.signer, c.start, c.end, "ipfs://terms", c.termsHash, c.nonce, c.deadline, c.signature
        ) returns (
            uint256 opened
        ) {
            _accepted(expected, "openEngagement");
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
            engagementsOpened++;
            id = opened;
        } catch (bytes memory reason) {
            _refused(reason, expected, "openEngagement");
        }
    }

    /// @dev The fuzzer draws most arguments from a dictionary of small numbers and addresses, which would take the
    ///      same branch of nearly every choice. Each call hashes its argument and takes every choice from a different
    ///      part of the hash.
    function _mix(uint256 seed) internal pure returns (uint256) {
        return uint256(keccak256(abi.encode(seed)));
    }

    function _providerHash(uint256 agentId, address provider, uint256 nonce, uint256 deadline)
        internal
        view
        returns (bytes32)
    {
        return keccak256(
            abi.encode(registry.PROVIDER_TYPEHASH(), agentId, provider, identity.ownerOf(agentId), nonce, deadline)
        );
    }

    function _engagementHash(Consent memory c) internal view returns (bytes32) {
        return keccak256(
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
    }

    function _accepted(bytes4 expected, string memory call) internal pure {
        assertEq(expected, bytes4(0), string.concat(call, " should have reverted"));
    }

    /// @dev A revert without data reads as bytes4(0), the prediction for success, so both have to be checked.
    function _refused(bytes memory reason, bytes4 expected, string memory call) internal pure {
        assertTrue(expected != bytes4(0), string.concat(call, " should have succeeded"));
        assertEq(reason, abi.encodePacked(expected), string.concat(call, " reverted with the wrong error"));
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

    /// @dev Outside a clean call one signature in eight is by the wrong key, one has a high s and one is the wrong
    ///      length. The contract signer checks its key with bare ecrecover, so it accepts a high s, and it refuses
    ///      everything while its answer is flipped off.
    function _signature(address signer, bytes32 structHash, uint256 seed, bool clean)
        internal
        view
        returns (bytes memory signature, bool valid)
    {
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", registry.DOMAIN_SEPARATOR(), structHash));
        (bool known, uint256 index) = _keyIndex(signer);
        if (!known) return (hex"", false);
        bool contractSigner = signer == address(wallet);
        uint256 mode = clean ? 3 : seed % 8;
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

    /// @dev A clean call starts at a random nonce and takes the first one the signer has not spent; any other call
    /// takes the nonce it draws, spent or not.
    function _nonce(address signer, uint256 seed, bool clean) internal view returns (uint256 nonce) {
        nonce = seed % NONCES;
        if (!clean) return nonce;
        for (uint256 i = 0; i < NONCES && spent[signer][nonce]; i++) {
            nonce = (nonce + 1) % NONCES;
        }
    }

    function _agent(uint256 seed) internal view returns (uint256) {
        return agents[seed % AGENTS];
    }

    /// @dev An agent left without a provider by a transfer or a removal gets one again soon, so that the calls that
    ///      need one keep working.
    function _agentWithoutProvider(uint256 seed) internal view returns (uint256) {
        for (uint256 i = 0; i < AGENTS; i++) {
            uint256 agentId = agents[(seed % AGENTS + i) % AGENTS];
            if (ghostProviderOf(agentId) == address(0)) return agentId;
        }
        return _agent(seed);
    }

    function _agentWithProvider(uint256 seed) internal view returns (uint256) {
        for (uint256 i = 0; i < AGENTS; i++) {
            uint256 agentId = agents[(seed % AGENTS + i) % AGENTS];
            if (ghostProviderOf(agentId) != address(0)) return agentId;
        }
        return _agent(seed);
    }

    /// @dev Five times in eight the owner; otherwise the approved address, the stored provider or any party at all.
    function _caller(uint256 agentId, uint256 seed) internal view returns (address) {
        uint256 pick = seed % 8;
        if (pick < 5) return identity.ownerOf(agentId);
        if (pick == 5 && identity.getApproved(agentId) != address(0)) return identity.getApproved(agentId);
        if (pick == 6 && records[agentId].provider != address(0)) return records[agentId].provider;
        uint256 other = (seed >> 8) % (parties.length + 1);
        return other == parties.length ? outsider : parties[other];
    }

    /// @dev A clean call is made by the client, the engagement's provider, the current provider or the owner.
    function _ender(IEngagementRegistry.Engagement memory e, uint256 seed, bool clean) internal view returns (address) {
        uint256 pick = seed % (clean ? 4 : 8);
        if (pick == 0) return e.client;
        if (pick == 1) return e.provider;
        if (pick == 2 && ghostProviderOf(e.agentId) != address(0)) return ghostProviderOf(e.agentId);
        if (pick < 4) return identity.ownerOf(e.agentId);
        // The owner and the provider of the stored record, which after a transfer are a former owner and a
        // suspended provider.
        if (pick == 4 && records[e.agentId].owner != address(0)) return records[e.agentId].owner;
        if (pick == 5 && records[e.agentId].provider != address(0)) return records[e.agentId].provider;
        return _caller(e.agentId, seed >> 3);
    }

    /// @dev Outside a clean call one id in eight is unknown and the rest are drawn at random. A clean call starts at a
    /// random id and takes the first engagement that can still be ended, so that ends keep landing as the record fills
    /// up with ended ones.
    function _engagementId(uint256 seed, bool clean) internal view returns (uint256) {
        uint256 count = ghost.length;
        if (count == 0 || (!clean && seed % 8 == 0)) return (seed >> 3) % 2 * (count + 1);
        uint256 id = 1 + (seed >> 8) % count;
        if (!clean) return id;
        for (uint256 i = 0; i < count; i++) {
            uint256 candidate = 1 + (id - 1 + i) % count;
            if (_endable(ghost[candidate - 1])) return candidate;
        }
        return id;
    }

    function _endable(IEngagementRegistry.Engagement memory e) internal view returns (bool) {
        return e.end == 0 || (e.end > block.timestamp && e.end != e.start);
    }

    /// @dev Outside a clean call a quarter of deadlines have passed. One in eight is the current second, the last at
    ///      which a signature still counts.
    function _deadline(uint256 seed, bool clean) internal view returns (uint256) {
        uint256 mode = seed % 8;
        if (mode < 2 && !clean) return block.timestamp - 1 - (seed >> 8) % 1 days;
        if (mode == 2) return block.timestamp;
        return block.timestamp + 1 + (seed >> 8) % 3 days;
    }

    /// @dev Starts at 0, the current second or up to two days ahead; ends open or up to eight days after the start.
    ///      Outside a clean call a quarter of starts are in the past and a quarter of ends are at or before the start.
    function _term(uint256 seed, bool clean) internal view returns (uint64 start, uint64 end) {
        uint64 nowTime = uint64(block.timestamp);
        uint256 startMode = seed % 8;
        if (startMode < 2 && !clean) start = nowTime - 1 - uint64((seed >> 8) % 1 days);
        else if (startMode < 3) start = nowTime;
        else if (startMode < 6) start = nowTime + 1 + uint64((seed >> 8) % 2 days);
        uint64 from = start == 0 ? nowTime : start;
        uint256 endMode = (seed >> 32) % 8;
        if (endMode == 0 && !clean) end = from;
        else if (endMode == 1 && !clean) end = from - 1;
        else if (endMode < (clean ? 3 : 4)) end = from + 1 + uint64((seed >> 40) % 8 days);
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
        bytes4[] memory selectors = new bytes4[](25);
        selectors[0] = RegistryHandler.setProvider.selector;
        selectors[1] = RegistryHandler.setProvider.selector;
        selectors[2] = RegistryHandler.setProvider.selector;
        selectors[3] = RegistryHandler.setProvider.selector;
        selectors[4] = RegistryHandler.unsetProvider.selector;
        selectors[5] = RegistryHandler.openEngagement.selector;
        selectors[6] = RegistryHandler.openEngagement.selector;
        selectors[7] = RegistryHandler.openEngagement.selector;
        selectors[8] = RegistryHandler.openEngagement.selector;
        selectors[9] = RegistryHandler.openEngagement.selector;
        selectors[10] = RegistryHandler.endEngagement.selector;
        selectors[11] = RegistryHandler.endEngagement.selector;
        selectors[12] = RegistryHandler.endEngagement.selector;
        selectors[13] = RegistryHandler.endEngagement.selector;
        selectors[14] = RegistryHandler.endEngagement.selector;
        selectors[15] = RegistryHandler.setRuntime.selector;
        selectors[16] = RegistryHandler.setRuntime.selector;
        selectors[17] = RegistryHandler.setRuntime.selector;
        selectors[18] = RegistryHandler.setRuntime.selector;
        selectors[19] = RegistryHandler.setRuntime.selector;
        selectors[20] = RegistryHandler.replay.selector;
        selectors[21] = RegistryHandler.mutate.selector;
        selectors[22] = RegistryHandler.mutate.selector;
        selectors[23] = RegistryHandler.warp.selector;
        selectors[24] = RegistryHandler.sendEther.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
        targetContract(address(handler));
    }

    function invariant_idsAreSequentialAndNeverReused() public view {
        IEngagementRegistry.Engagement[] memory all = handler.ghostEngagements();
        for (uint256 id = 1; id <= all.length; id++) {
            assertEq(registry.getEngagement(id).client, all[id - 1].client);
        }
        _assertUnknown(0);
        _assertUnknown(all.length + 1);

        uint256 listed;
        uint256[] memory agents = handler.agentList();
        for (uint256 i = 0; i < agents.length; i++) {
            uint256[] memory ids = registry.getAgentEngagements(agents[i]);
            for (uint256 j = 0; j < ids.length; j++) {
                if (j > 0) assertGt(ids[j], ids[j - 1]);
                assertEq(all[ids[j] - 1].agentId, agents[i]);
            }
            listed += ids.length;
        }
        assertEq(listed, all.length);

        listed = 0;
        address[] memory clients = handler.clientList();
        for (uint256 i = 0; i < clients.length; i++) {
            uint256[] memory ids = registry.getClientEngagements(clients[i]);
            for (uint256 j = 0; j < ids.length; j++) {
                if (j > 0) assertGt(ids[j], ids[j - 1]);
                assertEq(all[ids[j] - 1].client, clients[i]);
            }
            listed += ids.length;
        }
        assertEq(listed, all.length);
    }

    function invariant_engagementsKeepEveryFieldButTheEnd() public view {
        IEngagementRegistry.Engagement[] memory all = handler.ghostEngagements();
        for (uint256 id = 1; id <= all.length; id++) {
            IEngagementRegistry.Engagement memory stored = registry.getEngagement(id);
            assertEq(stored.agentId, all[id - 1].agentId);
            assertEq(stored.client, all[id - 1].client);
            assertEq(stored.provider, all[id - 1].provider);
            assertEq(stored.start, all[id - 1].start);
            assertEq(stored.openedAt, all[id - 1].openedAt);
            assertEq(stored.termsHash, all[id - 1].termsHash);
        }
    }

    function invariant_endOnlyMovesEarlier() public view {
        IEngagementRegistry.Engagement[] memory all = handler.ghostEngagements();
        for (uint256 id = 1; id <= all.length; id++) {
            assertEq(registry.getEngagement(id).end, all[id - 1].end);
        }
        assertEq(handler.endsMovedLater(), 0);
    }

    function invariant_noEngagementStartsBeforeItIsOpenedOrEndsBeforeItStarts() public view {
        uint256 count = handler.ghostCount();
        for (uint256 id = 1; id <= count; id++) {
            IEngagementRegistry.Engagement memory stored = registry.getEngagement(id);
            assertGe(stored.start, stored.openedAt);
            assertTrue(stored.end == 0 || stored.end >= stored.start);
        }
    }

    function invariant_spentNoncesAreNeverAcceptedAgain() public view {
        assertEq(handler.replaysAccepted(), 0);
        address[] memory signers = handler.clientList();
        for (uint256 i = 0; i < signers.length; i++) {
            bool[] memory spent = handler.spentNonces(signers[i]);
            for (uint256 nonce = 0; nonce < spent.length; nonce++) {
                assertEq(registry.nonceUsed(signers[i], nonce), spent[nonce]);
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

    /// @dev For a given agent the answer can only change at the start or end of one of that agent's engagements, so
    ///      0, now, the last second and either side of each of those cover every change, for every client.
    function invariant_isEngagedAgreesWithABruteForceScan() public view {
        IEngagementRegistry.Engagement[] memory all = handler.ghostEngagements();
        uint256[] memory agents = handler.agentList();
        address[] memory clients = handler.clientList();
        for (uint256 a = 0; a < agents.length; a++) {
            IEngagementRegistry.Engagement[] memory own = _engagementsOf(all, agents[a]);
            uint64[] memory times = new uint64[](own.length * 4 + 3);
            uint256 count = _addTime(times, 0, 0);
            count = _addTime(times, count, uint64(block.timestamp));
            count = _addTime(times, count, type(uint64).max);
            for (uint256 i = 0; i < own.length; i++) {
                count = _addTime(times, count, own[i].start);
                count = _addTime(times, count, own[i].start - 1);
                count = _addTime(times, count, own[i].end);
                count = _addTime(times, count, own[i].end == 0 ? own[i].start + 1 : own[i].end - 1);
            }
            for (uint256 c = 0; c < clients.length; c++) {
                for (uint256 t = 0; t < count; t++) {
                    assertEq(registry.isEngaged(agents[a], clients[c], times[t]), _engaged(own, clients[c], times[t]));
                }
            }
        }
    }

    function invariant_registryHoldsNoEther() public view {
        assertEq(address(registry).balance, 0);
        assertEq(handler.etherAccepted(), 0);
    }

    /// @dev Every invariant above also holds on a registry nobody writes to, so each run has to show that it did the
    ///      work the invariants are about. A run of 100 calls averages about 16 provider changes, 15 opens, 14 ends
    ///      and 17 evidence records, 63 writes in all; the floors sit far enough below that a correct run does not
    ///      miss them.
    function afterInvariant() public view {
        uint256 providerChanges = handler.providersNamed() + handler.providersRemoved();
        uint256 opened = handler.engagementsOpened();
        uint256 ended = handler.engagementsEnded();
        uint256 recorded = handler.runtimesRecorded();
        assertGe(providerChanges, 1, "no provider was named or removed in this run");
        assertGe(opened, 1, "no engagement was opened in this run");
        assertGe(ended, 1, "no engagement was ended in this run");
        assertGe(recorded, 1, "no evidence was recorded in this run");
        assertGe(
            providerChanges + opened + ended + recorded, 20, "fewer than 20 calls wrote to the registry in this run"
        );
    }

    /// @dev Most engagements open in the same few blocks, so their times repeat; each is checked once.
    function _addTime(uint64[] memory times, uint256 count, uint64 time) internal pure returns (uint256) {
        for (uint256 i = 0; i < count; i++) {
            if (times[i] == time) return count;
        }
        times[count] = time;
        return count + 1;
    }

    function _engagementsOf(IEngagementRegistry.Engagement[] memory all, uint256 agentId)
        internal
        pure
        returns (IEngagementRegistry.Engagement[] memory own)
    {
        uint256 count;
        for (uint256 i = 0; i < all.length; i++) {
            if (all[i].agentId == agentId) count++;
        }
        own = new IEngagementRegistry.Engagement[](count);
        count = 0;
        for (uint256 i = 0; i < all.length; i++) {
            if (all[i].agentId == agentId) own[count++] = all[i];
        }
    }

    function _engaged(IEngagementRegistry.Engagement[] memory own, address client, uint64 t)
        internal
        pure
        returns (bool)
    {
        for (uint256 i = 0; i < own.length; i++) {
            IEngagementRegistry.Engagement memory e = own[i];
            if (e.client == client && e.start <= t && (e.end == 0 || t < e.end)) return true;
        }
        return false;
    }

    function _assertUnknown(uint256 id) internal view {
        try registry.getEngagement(id) {
            revert("an unassigned engagement id answered");
        } catch (bytes memory reason) {
            assertEq(reason, abi.encodePacked(IEngagementRegistry.UnknownEngagement.selector));
        }
    }
}
