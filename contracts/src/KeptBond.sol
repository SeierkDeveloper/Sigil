// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IBurnableToken {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address who) external view returns (uint256);
    function burn(uint256 amount) external;
}

/// @title KeptBond
/// @notice A team locks SIGIL behind one of its Sigil Kept promises. When the promise runs its course the
///         bond goes back to the team; when Sigil Kept shows it broke, the bond is burned and SIGIL's supply
///         drops by that amount.
/// @dev Nobody can take a bond. The keeper (Sigil Kept's checker) can only propose a burn, with the leaf of
///      the sealed record that shows the break; the burn then waits BURN_DELAY, in public, before anyone
///      can carry it out, and the owner can cancel a wrong one in that time. A released bond only ever goes
///      to the wallet that posted it. Amounts are what the contract actually received.
contract KeptBond {
    enum State {
        None,
        Active,
        Released,
        Burned
    }

    struct Bond {
        address team;
        address token;
        bytes32 promiseId;
        uint128 amount;
        uint64 until;
        State state;
        /// @dev When a proposed burn may be carried out; zero when none is pending.
        uint64 burnAt;
        bytes32 evidence;
    }

    uint64 public constant MIN_TERM = 1 days;
    uint64 public constant MAX_TERM = 730 days;
    uint64 public constant BURN_DELAY = 2 days;

    IBurnableToken public immutable sigil;
    address public owner;
    address public keeper;
    uint256 public bondCount;
    /// @notice SIGIL held for active bonds.
    uint256 public totalBonded;
    /// @notice SIGIL burned from broken bonds, in total.
    uint256 public totalBurned;

    mapping(uint256 id => Bond) private _bonds;

    event Posted(uint256 indexed id, address indexed token, address indexed team, bytes32 promiseId, uint256 amount, uint64 until);
    event Released(uint256 indexed id, address indexed team, uint256 amount);
    event BurnProposed(uint256 indexed id, bytes32 evidence, uint64 burnAt);
    event BurnCancelled(uint256 indexed id);
    event Burned(uint256 indexed id, uint256 amount, bytes32 evidence);
    event KeeperChanged(address indexed previousKeeper, address indexed newKeeper);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    error NotOwner();
    error NotKeeper();
    error ZeroAddress();
    error ZeroAmount();
    error BadTerm();
    error NotActive();
    error NotYet();
    error BurnPending();
    error NoBurnPending();
    error Ended();
    error NothingReceived();
    error TransferFailed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(address sigilToken, address initialOwner, address initialKeeper) {
        if (sigilToken == address(0) || initialOwner == address(0) || initialKeeper == address(0)) revert ZeroAddress();
        sigil = IBurnableToken(sigilToken);
        owner = initialOwner;
        keeper = initialKeeper;
        emit OwnershipTransferred(address(0), initialOwner);
        emit KeeperChanged(address(0), initialKeeper);
    }

    /// @notice Locks `amount` SIGIL behind a promise of `token` until `until`. Approve this contract first.
    /// @param promiseId The promise's id in Sigil Kept, as keccak256 of its text id.
    function post(address token, bytes32 promiseId, uint256 amount, uint64 until) external returns (uint256 id) {
        if (token == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        if (until < block.timestamp + MIN_TERM || until > block.timestamp + MAX_TERM) revert BadTerm();
        uint256 before = sigil.balanceOf(address(this));
        if (!sigil.transferFrom(msg.sender, address(this), amount)) revert TransferFailed();
        uint256 received = sigil.balanceOf(address(this)) - before;
        if (received == 0) revert NothingReceived();
        id = ++bondCount;
        _bonds[id] = Bond({
            team: msg.sender,
            token: token,
            promiseId: promiseId,
            amount: uint128(received),
            until: until,
            state: State.Active,
            burnAt: 0,
            evidence: bytes32(0)
        });
        totalBonded += received;
        emit Posted(id, token, msg.sender, promiseId, received, until);
    }

    /// @notice Gives a bond back to the team that posted it, once its term is over and no burn is pending.
    ///         Anyone can call it; the SIGIL only ever goes to the team.
    function release(uint256 id) external {
        Bond storage b = _bonds[id];
        if (b.state != State.Active) revert NotActive();
        if (block.timestamp < b.until) revert NotYet();
        if (b.burnAt != 0) revert BurnPending();
        b.state = State.Released;
        uint256 amount = b.amount;
        totalBonded -= amount;
        if (!sigil.transfer(b.team, amount)) revert TransferFailed();
        emit Released(id, b.team, amount);
    }

    /// @notice The keeper says the promise broke, pointing at the sealed record that shows it.
    function proposeBurn(uint256 id, bytes32 evidence) external {
        if (msg.sender != keeper) revert NotKeeper();
        Bond storage b = _bonds[id];
        if (b.state != State.Active) revert NotActive();
        if (b.burnAt != 0) revert BurnPending();
        if (block.timestamp >= b.until) revert Ended();
        if (evidence == bytes32(0)) revert ZeroAmount();
        b.burnAt = uint64(block.timestamp) + BURN_DELAY;
        b.evidence = evidence;
        emit BurnProposed(id, evidence, b.burnAt);
    }

    /// @notice The owner stops a burn that should not happen, before it is carried out.
    function cancelBurn(uint256 id) external onlyOwner {
        Bond storage b = _bonds[id];
        if (b.state != State.Active) revert NotActive();
        if (b.burnAt == 0) revert NoBurnPending();
        b.burnAt = 0;
        b.evidence = bytes32(0);
        emit BurnCancelled(id);
    }

    /// @notice Burns a bond whose burn was proposed and has waited out BURN_DELAY. Anyone can call it.
    function executeBurn(uint256 id) external {
        Bond storage b = _bonds[id];
        if (b.state != State.Active) revert NotActive();
        if (b.burnAt == 0) revert NoBurnPending();
        if (block.timestamp < b.burnAt) revert NotYet();
        b.state = State.Burned;
        uint256 amount = b.amount;
        totalBonded -= amount;
        totalBurned += amount;
        sigil.burn(amount);
        emit Burned(id, amount, b.evidence);
    }

    function bondOf(uint256 id) external view returns (Bond memory) {
        return _bonds[id];
    }

    function setKeeper(address newKeeper) external onlyOwner {
        if (newKeeper == address(0)) revert ZeroAddress();
        emit KeeperChanged(keeper, newKeeper);
        keeper = newKeeper;
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }
}
