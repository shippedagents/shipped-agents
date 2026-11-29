// SPDX-License-Identifier: CC0-1.0
pragma solidity ^0.8.24;

bytes4 constant MAGIC = 0x1626ba7e;

/// @dev A smart account that accepts ECDSA signatures by one key, high s included, until it is told to stop.
contract KeySigner {
    address public immutable key;
    bool public accepting = true;

    constructor(address key_) {
        key = key_;
    }

    function setAccepting(bool accepting_) external {
        accepting = accepting_;
    }

    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        if (!accepting || signature.length != 65) return 0xffffffff;
        (bytes32 r, bytes32 s) = (bytes32(signature[0:32]), bytes32(signature[32:64]));
        return ecrecover(hash, uint8(signature[64]), r, s) == key ? MAGIC : bytes4(0xffffffff);
    }
}

/// @dev Returns exactly the bytes it was given, whatever it is asked.
contract RawSigner {
    bytes public answer;

    function setAnswer(bytes calldata answer_) external {
        answer = answer_;
    }

    function isValidSignature(bytes32, bytes calldata) external view returns (bytes4) {
        bytes memory data = answer;
        assembly {
            return(add(data, 32), mload(data))
        }
    }
}

contract RevertingSigner {
    function isValidSignature(bytes32, bytes calldata) external pure returns (bytes4) {
        revert("refused");
    }
}

contract GasBurningSigner {
    function isValidSignature(bytes32, bytes calldata) external pure returns (bytes4) {
        assembly {
            invalid()
        }
    }
}

/// @dev Code an EIP-7702 account could delegate to that accepts anything. It keeps no storage, so it answers the same
///      when it runs as the account's code.
contract AcceptAllSigner {
    function isValidSignature(bytes32, bytes calldata) external pure returns (bytes4) {
        return MAGIC;
    }
}

interface IEndEngagement {
    function endEngagement(uint256 engagementId) external;
}

/// @dev Tries to end an engagement from inside isValidSignature, then accepts.
contract ReentrantSigner {
    IEndEngagement public immutable registry;
    uint256 public immutable target;

    constructor(IEndEngagement registry_, uint256 target_) {
        registry = registry_;
        target = target_;
    }

    function isValidSignature(bytes32, bytes calldata) external returns (bytes4) {
        try registry.endEngagement(target) {} catch {}
        return MAGIC;
    }
}
