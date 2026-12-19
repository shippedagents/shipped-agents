// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {Counter} from "../src/Counter.sol";

/// No forge-std, so the project builds offline: a failed require fails the test.
contract CounterTest {
    Counter internal counter;

    function setUp() public {
        counter = new Counter();
    }

    function test_IncrementCounts() public {
        counter.increment();
        counter.increment();
        require(counter.number() == 2, "two increments make two");
    }

    function testFuzz_SetKeepsTheValue(uint256 value) public {
        counter.set(value);
        require(counter.number() == value, "set keeps the value");
    }
}
