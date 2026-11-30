// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// The ERC-8004 Identity Registry as the agent pool uses it: a wallet registers itself and becomes the agent's owner and
/// wallet, then sets the agent's URI. Tests put its runtime code at the registry's address on a plain anvil.
contract Identity8004 {
    mapping(uint256 => address) public ownerOf;
    mapping(uint256 => address) public getApproved;
    mapping(address => mapping(address => bool)) public isApprovedForAll;
    mapping(uint256 => address) public getAgentWallet;
    mapping(uint256 => string) public tokenURI;
    uint256 public count;

    event Transfer(address indexed from, address indexed to, uint256 indexed tokenId);
    event Registered(uint256 indexed agentId, string agentURI, address indexed owner);

    function register(string calldata agentURI) external returns (uint256 agentId) {
        agentId = ++count;
        ownerOf[agentId] = msg.sender;
        getAgentWallet[agentId] = msg.sender;
        tokenURI[agentId] = agentURI;
        emit Transfer(address(0), msg.sender, agentId);
        emit Registered(agentId, agentURI, msg.sender);
    }

    function setAgentURI(uint256 agentId, string calldata newURI) external {
        require(ownerOf[agentId] == msg.sender, "not the owner");
        tokenURI[agentId] = newURI;
    }
}
