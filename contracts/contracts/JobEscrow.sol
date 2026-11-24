// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title JobEscrow
/// @notice Holds each job's wage in escrow and moves it only according to fixed rules.
/// @dev Stage 3 scope: employer role management, job creation with deposit, hiring offers,
///      and pre-hire closing (cancel / expire). Post-hire flows are added in later stages.
///      There is no admin withdrawal, sweep, pause or upgrade path. Funds can only go to the
///      job's own employer or worker.
contract JobEscrow is ReentrancyGuard {
    using SafeERC20 for IERC20;

    // ---------------------------------------------------------------------
    // Types
    // ---------------------------------------------------------------------

    enum Status {
        NONE, // job does not exist
        FUNDED, // wage deposited, no worker offered
        OFFERED, // offer sent to a worker, waiting for acceptance
        HIRED, // worker accepted; unilateral cancel/refund no longer possible
        DISPUTED, // reserved for a later stage
        PAID, // reserved for a later stage
        CANCELLED, // closed and refunded to employer
        REFUNDED // reserved for a later stage
    }

    enum CompletionType {
        NONE,
        NORMAL, // reserved for a later stage
        TIMEOUT, // reserved for a later stage
        DISPUTE_PAID, // reserved for a later stage
        DISPUTE_REFUNDED, // reserved for a later stage
        CANCELLED_BY_EMPLOYER, // employer cancelled before work start without a hired worker
        EXPIRED, // work start passed without a hired worker
        CANCELLED_MUTUAL // reserved for a later stage
    }

    struct Job {
        address employer;
        uint64 workStart;
        Status status;
        CompletionType completionType;
        address worker; // offered worker (OFFERED) or hired worker (HIRED and later); zero otherwise
        uint64 workEnd;
        uint256 wage;
    }

    // ---------------------------------------------------------------------
    // Storage
    // ---------------------------------------------------------------------

    IERC20 public immutable token;

    address public admin;
    address public pendingAdmin;
    mapping(address account => bool) public isEmployer;

    /// @notice Next job id. Ids start at 1 so that 0 never refers to a real job.
    uint256 public nextJobId = 1;
    mapping(uint256 jobId => Job) private _jobs;

    // ---------------------------------------------------------------------
    // Events
    // ---------------------------------------------------------------------

    event AdminTransferStarted(address indexed currentAdmin, address indexed newAdmin);
    event AdminTransferred(address indexed previousAdmin, address indexed newAdmin);
    event EmployerGranted(address indexed account);
    event EmployerRevoked(address indexed account);

    event JobCreated(uint256 indexed jobId, address indexed employer, uint256 wage, uint64 workStart, uint64 workEnd);
    event WorkerOffered(uint256 indexed jobId, address indexed employer, address indexed worker);
    event OfferWithdrawn(uint256 indexed jobId, address indexed employer, address indexed worker);
    event OfferRejected(uint256 indexed jobId, address indexed employer, address indexed worker);
    event WorkerHired(uint256 indexed jobId, address indexed employer, address indexed worker);

    /// @notice Emitted exactly once per job when it reaches a final state and funds leave escrow.
    event JobFinalized(
        uint256 indexed jobId,
        address indexed employer,
        address indexed worker,
        Status status,
        CompletionType completionType,
        address recipient,
        uint256 amount
    );

    // ---------------------------------------------------------------------
    // Errors
    // ---------------------------------------------------------------------

    error ZeroAddress();
    error NotAdmin();
    error NotPendingAdmin();
    error RoleUnchanged(address account);
    error NotEmployer(address account);
    error InvalidWage();
    error InvalidSchedule();
    error DepositMismatch(uint256 expected, uint256 received);
    error JobNotFound(uint256 jobId);
    error NotJobEmployer(uint256 jobId);
    error NotOfferedWorker(uint256 jobId);
    error InvalidWorker();
    error InvalidStatus(uint256 jobId, Status current);
    error WorkAlreadyStarted(uint256 jobId);
    error WorkNotStarted(uint256 jobId);

    // ---------------------------------------------------------------------
    // Constructor
    // ---------------------------------------------------------------------

    constructor(IERC20 token_) {
        if (address(token_) == address(0)) revert ZeroAddress();
        token = token_;
        admin = msg.sender;
        emit AdminTransferred(address(0), msg.sender);
    }

    // ---------------------------------------------------------------------
    // Admin: role management only (no access to funds or jobs)
    // ---------------------------------------------------------------------

    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAdmin();
        _;
    }

    /// @notice Starts a two-step admin transfer. Passing address(0) cancels a pending transfer.
    function transferAdmin(address newAdmin) external onlyAdmin {
        pendingAdmin = newAdmin;
        emit AdminTransferStarted(admin, newAdmin);
    }

    /// @notice Completes the admin transfer. Only the pending admin can call this.
    function acceptAdmin() external {
        if (msg.sender != pendingAdmin) revert NotPendingAdmin();
        emit AdminTransferred(admin, msg.sender);
        admin = msg.sender;
        pendingAdmin = address(0);
    }

    function grantEmployer(address account) external onlyAdmin {
        if (account == address(0)) revert ZeroAddress();
        if (isEmployer[account]) revert RoleUnchanged(account);
        isEmployer[account] = true;
        emit EmployerGranted(account);
    }

    /// @notice Revoking blocks new jobs, new offers and acceptance of pending offers.
    ///         Hired jobs are not affected.
    function revokeEmployer(address account) external onlyAdmin {
        if (!isEmployer[account]) revert RoleUnchanged(account);
        isEmployer[account] = false;
        emit EmployerRevoked(account);
    }

    // ---------------------------------------------------------------------
    // Job creation (deposit is atomic with creation)
    // ---------------------------------------------------------------------

    /// @notice Creates a job and deposits `wage` tokens from the caller in the same transaction.
    /// @dev Requires prior ERC-20 approval. Reverts unless the escrow balance increases by exactly `wage`.
    function createJob(uint256 wage, uint64 workStart, uint64 workEnd)
        external
        nonReentrant
        returns (uint256 jobId)
    {
        if (!isEmployer[msg.sender]) revert NotEmployer(msg.sender);
        if (wage == 0) revert InvalidWage();
        if (workStart <= block.timestamp || workEnd <= workStart) revert InvalidSchedule();

        jobId = nextJobId++;
        _jobs[jobId] = Job({
            employer: msg.sender,
            workStart: workStart,
            status: Status.FUNDED,
            completionType: CompletionType.NONE,
            worker: address(0),
            workEnd: workEnd,
            wage: wage
        });

        uint256 balanceBefore = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), wage);
        uint256 received = token.balanceOf(address(this)) - balanceBefore;
        if (received != wage) revert DepositMismatch(wage, received);

        emit JobCreated(jobId, msg.sender, wage, workStart, workEnd);
    }

    // ---------------------------------------------------------------------
    // Hiring (all allowed only before work start)
    // ---------------------------------------------------------------------

    function hireWorker(uint256 jobId, address worker) external {
        Job storage job = _existingJob(jobId);
        if (msg.sender != job.employer) revert NotJobEmployer(jobId);
        if (!isEmployer[msg.sender]) revert NotEmployer(msg.sender);
        _requireStatus(jobId, job, Status.FUNDED);
        _requireBeforeStart(jobId, job);
        if (worker == address(0) || worker == job.employer) revert InvalidWorker();

        job.worker = worker;
        job.status = Status.OFFERED;
        emit WorkerOffered(jobId, job.employer, worker);
    }

    function withdrawOffer(uint256 jobId) external {
        Job storage job = _existingJob(jobId);
        if (msg.sender != job.employer) revert NotJobEmployer(jobId);
        _requireStatus(jobId, job, Status.OFFERED);
        _requireBeforeStart(jobId, job);

        address worker = job.worker;
        job.worker = address(0);
        job.status = Status.FUNDED;
        emit OfferWithdrawn(jobId, job.employer, worker);
    }

    function rejectOffer(uint256 jobId) external {
        Job storage job = _existingJob(jobId);
        _requireStatus(jobId, job, Status.OFFERED);
        if (msg.sender != job.worker) revert NotOfferedWorker(jobId);
        _requireBeforeStart(jobId, job);

        job.worker = address(0);
        job.status = Status.FUNDED;
        emit OfferRejected(jobId, job.employer, msg.sender);
    }

    /// @notice Offered worker accepts. Checks the employer's current role at acceptance time,
    ///         so a revoked employer's pending offer cannot be accepted until the role is granted again.
    function acceptHire(uint256 jobId) external {
        Job storage job = _existingJob(jobId);
        _requireStatus(jobId, job, Status.OFFERED);
        if (msg.sender != job.worker) revert NotOfferedWorker(jobId);
        _requireBeforeStart(jobId, job);
        if (!isEmployer[job.employer]) revert NotEmployer(job.employer);

        job.status = Status.HIRED;
        emit WorkerHired(jobId, job.employer, msg.sender);
    }

    // ---------------------------------------------------------------------
    // Pre-hire closing (refund to employer; no role check)
    // ---------------------------------------------------------------------

    function cancelJob(uint256 jobId) external nonReentrant {
        Job storage job = _existingJob(jobId);
        if (msg.sender != job.employer) revert NotJobEmployer(jobId);
        _requirePreHire(jobId, job);
        _requireBeforeStart(jobId, job);

        _closePreHire(jobId, job, CompletionType.CANCELLED_BY_EMPLOYER);
    }

    function expireJob(uint256 jobId) external nonReentrant {
        Job storage job = _existingJob(jobId);
        if (msg.sender != job.employer) revert NotJobEmployer(jobId);
        _requirePreHire(jobId, job);
        if (block.timestamp < job.workStart) revert WorkNotStarted(jobId);

        _closePreHire(jobId, job, CompletionType.EXPIRED);
    }

    // ---------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------

    /// @notice Returns the job. A non-existent job returns a zeroed struct with status NONE.
    function getJob(uint256 jobId) external view returns (Job memory) {
        return _jobs[jobId];
    }

    // ---------------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------------

    function _existingJob(uint256 jobId) private view returns (Job storage job) {
        job = _jobs[jobId];
        if (job.status == Status.NONE) revert JobNotFound(jobId);
    }

    function _requireStatus(uint256 jobId, Job storage job, Status expected) private view {
        if (job.status != expected) revert InvalidStatus(jobId, job.status);
    }

    function _requirePreHire(uint256 jobId, Job storage job) private view {
        if (job.status != Status.FUNDED && job.status != Status.OFFERED) revert InvalidStatus(jobId, job.status);
    }

    function _requireBeforeStart(uint256 jobId, Job storage job) private view {
        if (block.timestamp >= job.workStart) revert WorkAlreadyStarted(jobId);
    }

    /// @dev Effects before interaction: state is final before tokens move.
    function _closePreHire(uint256 jobId, Job storage job, CompletionType completionType) private {
        job.status = Status.CANCELLED;
        job.completionType = completionType;
        job.worker = address(0); // an unaccepted offer is not a hire

        emit JobFinalized(jobId, job.employer, address(0), Status.CANCELLED, completionType, job.employer, job.wage);
        token.safeTransfer(job.employer, job.wage);
    }
}
