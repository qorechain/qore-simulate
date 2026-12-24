// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

/// Demo contracts for the qore-simulate live run: nested calls, events,
/// a custom error raised in a nested frame, a require string and a gas burner.
contract Vault {
    event Deposited(address indexed who, uint256 amount, uint256 total);
    error TooLarge(uint256 amount, uint256 limit);

    mapping(address => uint256) public balanceOf;
    uint256 public total;

    function deposit(address who, uint256 amount) external returns (uint256) {
        if (amount > 1000) revert TooLarge(amount, 1000);
        balanceOf[who] += amount;
        total += amount;
        emit Deposited(who, amount, total);
        return total;
    }
}

contract Router {
    event Routed(address indexed caller, uint256 n, uint256 total);

    Vault public immutable vault;

    constructor() {
        vault = new Vault();
    }

    function route(uint256 n) external returns (uint256 t) {
        for (uint256 i = 0; i < n; i++) {
            t = vault.deposit(msg.sender, 10 * (i + 1));
        }
        emit Routed(msg.sender, n, t);
    }

    function routeBig(uint256 amount) external returns (uint256) {
        return vault.deposit(msg.sender, amount);
    }

    function guarded(uint256 x) external pure returns (uint256) {
        require(x < 10, "x must be below 10");
        return x * 2;
    }

    function burn(uint256 iters) external pure returns (uint256 acc) {
        for (uint256 i = 0; i < iters; i++) {
            acc ^= uint256(keccak256(abi.encode(acc, i)));
        }
    }
}
