// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

contract Counter {
    uint256 public number;

    event Changed(uint256 number);

    function increment() external {
        number += 1;
        emit Changed(number);
    }

    function set(uint256 value) external {
        number = value;
        emit Changed(value);
    }
}
