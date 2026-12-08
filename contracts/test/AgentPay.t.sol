// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Checkout} from "../src/Checkout.sol";
import {MockUSD8} from "../src/mocks/MockUSD8.sol";

/// @notice Unit tests for the AgentPay checkout flow against MockUSD8 (same EIP-712
///         domain and EIP-3009 surface as the real tUSD8).
contract AgentPayTest is Test {
    MockUSD8 token;
    Checkout checkout;
    address merchant = makeAddr("merchant");
    address relayer = makeAddr("relayer");

    uint256 buyerPk = 0xB0B5;
    address buyer;

    bytes32 orderId = keccak256("invoice-0001");
    uint256 price = 2.5e6; // 2.50 tUSD8

    function setUp() public {
        buyer = vm.addr(buyerPk);
        token = new MockUSD8();
        checkout = new Checkout(token, merchant);
        token.mint(buyer, 100e6);
    }

    function test_PayWithApproval() public {
        vm.startPrank(buyer);
        token.approve(address(checkout), price);
        checkout.pay(orderId, price);
        vm.stopPrank();

        assertTrue(checkout.isPaid(orderId));
        assertEq(token.balanceOf(merchant), price);
        Checkout.Payment memory p = checkout.paymentOf(orderId);
        assertEq(p.payer, buyer);
        assertEq(p.amount, price);
    }

    function test_PayGaslessWithAuthorization() public {
        (uint8 v, bytes32 r, bytes32 s) = _signAuthorization(buyer, price, checkout.authorizationNonce(orderId));

        vm.prank(relayer); // relayer submits; buyer never sends a transaction
        checkout.payWithAuthorization(orderId, buyer, price, 0, block.timestamp + 600, v, r, s);

        assertTrue(checkout.isPaid(orderId));
        assertEq(token.balanceOf(merchant), price);
        assertEq(token.balanceOf(buyer), 100e6 - price);
    }

    function test_CannotPayTwice() public {
        vm.startPrank(buyer);
        token.approve(address(checkout), price * 2);
        checkout.pay(orderId, price);
        vm.expectRevert(abi.encodeWithSelector(Checkout.AlreadyPaid.selector, orderId));
        checkout.pay(orderId, price);
        vm.stopPrank();
    }

    /// @notice The trap the kit docs warn about: anyone can pay any amount, so `isPaid`
    ///         alone proves nothing. This records a short payment; AgentPay's reconciler
    ///         must flag it AMOUNT_MISMATCH instead of settled (covered in the agent run).
    function test_ShortPaymentStillMarksPaidOnChain() public {
        uint256 shortAmount = 1e6; // 1.00 instead of 2.50
        vm.startPrank(buyer);
        token.approve(address(checkout), shortAmount);
        checkout.pay(orderId, shortAmount);
        vm.stopPrank();

        assertTrue(checkout.isPaid(orderId)); // on-chain flag says "paid"...
        assertEq(checkout.paymentOf(orderId).amount, shortAmount); // ...but the amount is wrong
    }

    function test_AuthorizationNonceBindsOrder() public {
        // A signature made for a different order id must not pay this one.
        bytes32 otherOrder = keccak256("invoice-9999");
        (uint8 v, bytes32 r, bytes32 s) = _signAuthorization(buyer, price, checkout.authorizationNonce(otherOrder));

        vm.prank(relayer);
        vm.expectRevert(); // token rejects: nonce does not match the signed message
        checkout.payWithAuthorization(orderId, buyer, price, 0, block.timestamp + 600, v, r, s);
    }

    function _signAuthorization(address from, uint256 value, bytes32 nonce)
        internal
        view
        returns (uint8 v, bytes32 r, bytes32 s)
    {
        bytes32 structHash = keccak256(
            abi.encode(
                token.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(),
                from,
                address(checkout),
                value,
                uint256(0),
                block.timestamp + 600,
                nonce
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", token.DOMAIN_SEPARATOR(), structHash));
        (v, r, s) = vm.sign(buyerPk, digest);
    }
}
