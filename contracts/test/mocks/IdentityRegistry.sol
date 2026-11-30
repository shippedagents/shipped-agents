// SPDX-License-Identifier: CC0-1.0
pragma solidity ^0.8.24;

/// @dev Answers the four reads the Engagement Registry makes the way the ERC-8004 Identity Registry on Robinhood Chain
/// does: `ownerOf` and `getApproved` revert for an agent that does not exist, `getAgentWallet` returns zero for one,
/// and a transfer clears the approval and the wallet. `burn`, `setDown` and `setOverrideOwner` stand in for what an
/// upgrade of that proxy could do.
contract IdentityRegistry {
    error ERC721NonexistentToken(uint256 tokenId);
    error Unavailable();

    mapping(uint256 => address) private _owners;
    mapping(uint256 => address) private _approvals;
    mapping(uint256 => address) private _wallets;
    mapping(address => mapping(address => bool)) private _operators;
    uint256 public count;
    bool public down;
    address public overrideOwner;

    function ownerOf(uint256 agentId) public view returns (address owner) {
        if (down) revert Unavailable();
        owner = _owners[agentId];
        if (owner == address(0)) revert ERC721NonexistentToken(agentId);
        if (overrideOwner != address(0)) return overrideOwner;
    }

    function getApproved(uint256 agentId) external view returns (address) {
        ownerOf(agentId);
        return _approvals[agentId];
    }

    function isApprovedForAll(address owner, address operator) external view returns (bool) {
        if (down) revert Unavailable();
        if (overrideOwner != address(0)) return operator == overrideOwner;
        return _operators[owner][operator];
    }

    function getAgentWallet(uint256 agentId) external view returns (address) {
        if (down) revert Unavailable();
        return _wallets[agentId];
    }

    function register(address owner) external returns (uint256 agentId) {
        agentId = ++count;
        _owners[agentId] = owner;
        _wallets[agentId] = owner;
    }

    function transfer(uint256 agentId, address to) external {
        _owners[agentId] = to;
        delete _approvals[agentId];
        delete _wallets[agentId];
    }

    function burn(uint256 agentId) external {
        delete _owners[agentId];
        delete _approvals[agentId];
        delete _wallets[agentId];
    }

    function approve(uint256 agentId, address to) external {
        _approvals[agentId] = to;
    }

    function setApprovalForAll(address owner, address operator, bool approved) external {
        _operators[owner][operator] = approved;
    }

    function setAgentWallet(uint256 agentId, address wallet) external {
        _wallets[agentId] = wallet;
    }

    function setDown(bool down_) external {
        down = down_;
    }

    function setOverrideOwner(address overrideOwner_) external {
        overrideOwner = overrideOwner_;
    }
}
