// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title KeptRegistry
/// @notice Sigil Kept's verdict on Robinhood Chain tokens, on chain, for any app, bot or contract to read:
///         whether a token's team is verified, whether its supply checks came back clean, and how many of
///         its promises were kept. Each entry points at the sealed Kept record it comes from.
/// @dev Written by Kept's updater only when an entry changes. A reader should treat `updatedAt` as the
///      age of the answer; a token never written reads as State.Unknown.
contract KeptRegistry {
    enum State {
        Unknown,
        Listed,
        Verified,
        Revoked
    }

    struct Status {
        State state;
        bool clean;
        uint16 kept;
        uint16 decided;
        uint64 verifiedSince;
        uint64 updatedAt;
        /// @dev The leaf of the sealed Kept record behind this entry.
        bytes32 record;
    }

    address public owner;
    address public updater;
    uint256 public entries;

    mapping(address token => Status) private _status;

    event StatusSet(address indexed token, State state, bool clean, uint16 kept, uint16 decided, bytes32 record);
    event UpdaterChanged(address indexed previousUpdater, address indexed newUpdater);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    error NotOwner();
    error NotUpdater();
    error ZeroAddress();
    error LengthMismatch();
    error BadCounts();

    constructor(address initialOwner, address initialUpdater) {
        if (initialOwner == address(0) || initialUpdater == address(0)) revert ZeroAddress();
        owner = initialOwner;
        updater = initialUpdater;
        emit OwnershipTransferred(address(0), initialOwner);
        emit UpdaterChanged(address(0), initialUpdater);
    }

    function setStatuses(address[] calldata tokens, Status[] calldata statuses) external {
        if (msg.sender != updater) revert NotUpdater();
        if (tokens.length != statuses.length) revert LengthMismatch();
        for (uint256 i; i < tokens.length; ++i) {
            address token = tokens[i];
            if (token == address(0)) revert ZeroAddress();
            Status calldata s = statuses[i];
            if (s.kept > s.decided) revert BadCounts();
            if (_status[token].updatedAt == 0) ++entries;
            _status[token] = Status({
                state: s.state,
                clean: s.clean,
                kept: s.kept,
                decided: s.decided,
                verifiedSince: s.verifiedSince,
                updatedAt: uint64(block.timestamp),
                record: s.record
            });
            emit StatusSet(token, s.state, s.clean, s.kept, s.decided, s.record);
        }
    }

    function statusOf(address token) external view returns (Status memory) {
        return _status[token];
    }

    function isVerified(address token) external view returns (bool) {
        return _status[token].state == State.Verified;
    }

    /// @notice Verified, with clean supply checks.
    function isClean(address token) external view returns (bool) {
        Status storage s = _status[token];
        return s.state == State.Verified && s.clean;
    }

    function setUpdater(address newUpdater) external {
        if (msg.sender != owner) revert NotOwner();
        if (newUpdater == address(0)) revert ZeroAddress();
        emit UpdaterChanged(updater, newUpdater);
        updater = newUpdater;
    }

    function transferOwnership(address newOwner) external {
        if (msg.sender != owner) revert NotOwner();
        if (newOwner == address(0)) revert ZeroAddress();
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }
}
