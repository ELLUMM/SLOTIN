// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ERC2771Context} from "@openzeppelin/contracts/metatx/ERC2771Context.sol";

/// @title JobEscrow
/// @notice Holds each job's wage in escrow and moves it only according to fixed rules.
/// @dev Employer role management, job creation with deposit (work category and terms hash fixed
///      on-chain), hiring offers, pre-hire closing
///      (cancel / expire), mutual cancellation after hiring, completion approval, timeout claim,
///      employer dispute and mutually agreed settlement.
///      There is no admin withdrawal, sweep, forced settlement, pause or upgrade path.
///      Funds can only go to the job's own employer or worker.
///
///      Time windows for a HIRED job (deadline = workEnd + DISPUTE_WINDOW):
///        mutual cancellation   now < workStart
///        raiseDispute          workStart <= now < deadline
///        approveCompletion     workEnd <= now < deadline
///        claimPayment          deadline <= now
///      A DISPUTED job can only be closed by a settlement both parties agree to (no time limit).
///
///      Gas sponsoring (ERC-2771): user functions identify the caller with _msgSender(), which is the
///      signer of a request relayed through the single trusted forwarder fixed at deployment, or
///      msg.sender for direct calls (the direct path stays open). Admin functions accept direct calls
///      only and reject calls from the forwarder. tx.origin is never used.
contract JobEscrow is ReentrancyGuard, ERC2771Context {
    using SafeERC20 for IERC20;

    // ---------------------------------------------------------------------
    // Types
    // ---------------------------------------------------------------------

    enum Status {
        NONE, // job does not exist
        FUNDED, // wage deposited, no worker offered
        OFFERED, // offer sent to a worker, waiting for acceptance
        HIRED, // worker accepted; unilateral cancel/refund no longer possible
        DISPUTED, // employer raised a dispute; funds frozen until both parties agree on a settlement
        PAID, // wage paid to the worker
        CANCELLED, // closed and refunded to employer (pre-hire or mutual cancellation)
        REFUNDED // dispute settled as a full refund to the employer
    }

    enum CompletionType {
        NONE,
        NORMAL, // employer approved completion
        TIMEOUT, // worker claimed after the deadline without employer response
        DISPUTE_PAID, // dispute settled: full wage to the worker
        DISPUTE_REFUNDED, // dispute settled: full wage back to the employer
        CANCELLED_BY_EMPLOYER, // employer cancelled before work start without a hired worker
        EXPIRED, // work start passed without a hired worker
        CANCELLED_MUTUAL // both parties agreed to cancel before work start
    }

    enum SettlementOutcome {
        NONE,
        PAY_WORKER, // full wage to the worker
        REFUND_EMPLOYER // full wage back to the employer
    }

    struct Job {
        address employer;
        uint64 workStart;
        Status status;
        CompletionType completionType;
        uint16 workCategoryCode; // work category (1..MAX_WORK_CATEGORY_CODE), fixed at creation
        address worker; // offered worker (OFFERED) or hired worker (HIRED and later); zero otherwise
        uint64 workEnd;
        uint32 offerNonce; // version of the latest hiring offer (incremented on each offer, never reset)
        uint256 wage;
        bytes32 termsHash; // hash of the canonical off-chain work terms, fixed at creation (never zero)
        address cancelRequester; // pending mutual-cancellation requester; void once now >= workStart
        uint64 cancelNonce; // version of the latest cancellation request (incremented on each request)
        address proposer; // proposer of the pending settlement; zero if none
        uint64 settlementNonce; // version of the latest settlement proposal (incremented on each proposal)
        SettlementOutcome proposedOutcome; // outcome of the pending settlement; NONE if none
    }

    /// @notice Employer response window after work end. Fixed; there is no setter.
    uint256 public constant DISPUTE_WINDOW = 72 hours;

    /// @notice Highest defined work category code. Codes are 1..MAX_WORK_CATEGORY_CODE
    ///         (1 cafe, 2 restaurant, 3 convenience store, 4 general retail, 5 other);
    ///         0 means unspecified and is rejected.
    uint16 public constant MAX_WORK_CATEGORY_CODE = 5;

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

    event JobCreated(
        uint256 indexed jobId,
        address indexed employer,
        uint16 indexed workCategoryCode,
        uint256 wage,
        uint64 workStart,
        uint64 workEnd,
        bytes32 termsHash
    );
    event WorkerOffered(uint256 indexed jobId, address indexed employer, address indexed worker, uint32 nonce);
    event OfferWithdrawn(uint256 indexed jobId, address indexed employer, address indexed worker, uint32 nonce);
    event OfferRejected(uint256 indexed jobId, address indexed employer, address indexed worker, uint32 nonce);
    event WorkerHired(uint256 indexed jobId, address indexed employer, address indexed worker, uint32 nonce, bytes32 termsHash);
    event CancellationRequested(uint256 indexed jobId, address indexed requester, uint64 nonce);
    event CancellationRejected(uint256 indexed jobId, address indexed requester, address indexed rejecter, uint64 nonce);
    event DisputeRaised(uint256 indexed jobId, address indexed employer, address indexed worker);
    event SettlementProposed(uint256 indexed jobId, address indexed proposer, uint64 nonce, SettlementOutcome outcome);
    event SettlementRejected(uint256 indexed jobId, address indexed proposer, address indexed rejecter, uint64 nonce);
    event SettlementWithdrawn(uint256 indexed jobId, address indexed proposer, uint64 nonce);

    /// @notice Emitted exactly once per job when it reaches a final state and funds leave escrow.
    ///         `actor` is the account that finalized the job (_msgSender(): the signer of a relayed
    ///         request or the direct caller), never tx.origin / tx.from (the relayer when relayed).
    event JobFinalized(
        uint256 indexed jobId,
        address indexed employer,
        address indexed worker,
        Status status,
        CompletionType completionType,
        address recipient,
        uint256 amount,
        address actor
    );

    // ---------------------------------------------------------------------
    // Errors
    // ---------------------------------------------------------------------

    error ZeroAddress();
    error NotAdmin();
    error ForwardedCallNotAllowed();
    error NotPendingAdmin();
    error RoleUnchanged(address account);
    error NotEmployer(address account);
    error InvalidWage();
    error InvalidSchedule();
    error InvalidWorkCategory(uint16 code);
    error InvalidTermsHash();
    error DepositMismatch(uint256 expected, uint256 received);
    error JobNotFound(uint256 jobId);
    error NotJobEmployer(uint256 jobId);
    error NotOfferedWorker(uint256 jobId);
    error InvalidWorker();
    error OfferNonceMismatch(uint256 jobId, uint32 current, uint32 provided);
    error TermsHashMismatch(uint256 jobId, bytes32 current, bytes32 provided);
    error InvalidStatus(uint256 jobId, Status current);
    error WorkAlreadyStarted(uint256 jobId);
    error WorkNotStarted(uint256 jobId);
    error WorkNotEnded(uint256 jobId);
    error DeadlinePassed(uint256 jobId);
    error DeadlineNotReached(uint256 jobId);
    error NotJobWorker(uint256 jobId);
    error NotJobParty(uint256 jobId);
    error CancellationAlreadyPending(uint256 jobId);
    error NoPendingCancellation(uint256 jobId);
    error NotCancellationCounterparty(uint256 jobId);
    error CancellationNonceMismatch(uint256 jobId, uint64 current, uint64 provided);
    error InvalidOutcome();
    error SettlementAlreadyPending(uint256 jobId);
    error NoPendingSettlement(uint256 jobId);
    error NotSettlementCounterparty(uint256 jobId);
    error NotSettlementProposer(uint256 jobId);
    error SettlementNonceMismatch(uint256 jobId, uint64 current, uint64 provided);
    error SettlementOutcomeMismatch(uint256 jobId, SettlementOutcome pending, SettlementOutcome provided);

    // ---------------------------------------------------------------------
    // Constructor
    // ---------------------------------------------------------------------

    /// @param trustedForwarder_ The ERC-2771 forwarder trusted to relay signed user requests.
    ///        Immutable (ERC2771Context); there is no setter.
    constructor(IERC20 token_, address trustedForwarder_) ERC2771Context(trustedForwarder_) {
        if (address(token_) == address(0) || trustedForwarder_ == address(0)) revert ZeroAddress();
        token = token_;
        // The deployer is a direct caller; a constructor is never reached through the forwarder.
        admin = msg.sender;
        emit AdminTransferred(address(0), msg.sender);
    }

    // ---------------------------------------------------------------------
    // Admin: role management only (no access to funds or jobs). Direct calls only:
    // these functions use msg.sender on purpose and reject calls arriving via the forwarder.
    // ---------------------------------------------------------------------

    modifier onlyDirect() {
        if (isTrustedForwarder(msg.sender)) revert ForwardedCallNotAllowed();
        _;
    }

    modifier onlyAdmin() {
        if (isTrustedForwarder(msg.sender)) revert ForwardedCallNotAllowed();
        if (msg.sender != admin) revert NotAdmin();
        _;
    }

    /// @notice Starts a two-step admin transfer. Passing address(0) cancels a pending transfer.
    function transferAdmin(address newAdmin) external onlyAdmin {
        pendingAdmin = newAdmin;
        emit AdminTransferStarted(admin, newAdmin);
    }

    /// @notice Completes the admin transfer. Only the pending admin can call this.
    function acceptAdmin() external onlyDirect {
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
    ///         `workCategoryCode` and `termsHash` (hash of the canonical off-chain work terms) are fixed
    ///         for the life of the job.
    /// @dev Requires prior ERC-20 approval. Reverts unless the escrow balance increases by exactly `wage`.
    function createJob(uint256 wage, uint64 workStart, uint64 workEnd, uint16 workCategoryCode, bytes32 termsHash)
        external
        nonReentrant
        returns (uint256 jobId)
    {
        address employer = _msgSender();
        if (!isEmployer[employer]) revert NotEmployer(employer);
        if (wage == 0) revert InvalidWage();
        if (workStart <= block.timestamp || workEnd <= workStart) revert InvalidSchedule();
        if (workCategoryCode == 0 || workCategoryCode > MAX_WORK_CATEGORY_CODE) {
            revert InvalidWorkCategory(workCategoryCode);
        }
        if (termsHash == bytes32(0)) revert InvalidTermsHash();

        jobId = nextJobId++;
        _jobs[jobId] = Job({
            employer: employer,
            workStart: workStart,
            status: Status.FUNDED,
            completionType: CompletionType.NONE,
            workCategoryCode: workCategoryCode,
            worker: address(0),
            workEnd: workEnd,
            offerNonce: 0,
            wage: wage,
            termsHash: termsHash,
            cancelRequester: address(0),
            cancelNonce: 0,
            proposer: address(0),
            settlementNonce: 0,
            proposedOutcome: SettlementOutcome.NONE
        });

        uint256 balanceBefore = token.balanceOf(address(this));
        // Funds are pulled from the identified employer (the request signer when relayed), never
        // from the relayer or the forwarder.
        token.safeTransferFrom(employer, address(this), wage);
        uint256 received = token.balanceOf(address(this)) - balanceBefore;
        if (received != wage) revert DepositMismatch(wage, received);

        emit JobCreated(jobId, employer, workCategoryCode, wage, workStart, workEnd, termsHash);
    }

    // ---------------------------------------------------------------------
    // Hiring (all allowed only before work start)
    // Each offer gets a new version (offerNonce). Responses name the version they answer, so a
    // response meant for an earlier offer can never apply to a later offer, even to the same worker.
    // ---------------------------------------------------------------------

    function hireWorker(uint256 jobId, address worker) external {
        Job storage job = _existingJob(jobId);
        address sender = _msgSender();
        if (sender != job.employer) revert NotJobEmployer(jobId);
        if (!isEmployer[sender]) revert NotEmployer(sender);
        _requireStatus(jobId, job, Status.FUNDED);
        _requireBeforeStart(jobId, job);
        if (worker == address(0) || worker == job.employer) revert InvalidWorker();

        uint32 nonce = job.offerNonce + 1;
        job.offerNonce = nonce;
        job.worker = worker;
        job.status = Status.OFFERED;
        emit WorkerOffered(jobId, job.employer, worker, nonce);
    }

    /// @notice Employer withdraws offer `nonce`.
    function withdrawOffer(uint256 jobId, uint32 nonce) external {
        Job storage job = _existingJob(jobId);
        if (_msgSender() != job.employer) revert NotJobEmployer(jobId);
        _requireStatus(jobId, job, Status.OFFERED);
        _requireBeforeStart(jobId, job);
        _requireOfferNonce(jobId, job, nonce);

        address worker = job.worker;
        job.worker = address(0);
        job.status = Status.FUNDED;
        emit OfferWithdrawn(jobId, job.employer, worker, nonce);
    }

    /// @notice Offered worker rejects offer `nonce`.
    function rejectOffer(uint256 jobId, uint32 nonce) external {
        Job storage job = _existingJob(jobId);
        _requireStatus(jobId, job, Status.OFFERED);
        address sender = _msgSender();
        if (sender != job.worker) revert NotOfferedWorker(jobId);
        _requireBeforeStart(jobId, job);
        _requireOfferNonce(jobId, job, nonce);

        job.worker = address(0);
        job.status = Status.FUNDED;
        emit OfferRejected(jobId, job.employer, sender, nonce);
    }

    /// @notice Offered worker accepts offer `nonce` under the work terms identified by `termsHash`,
    ///         which must equal the hash recorded at job creation. Checks the employer's current role at
    ///         acceptance time, so a revoked employer's pending offer cannot be accepted until the role is
    ///         granted again.
    function acceptHire(uint256 jobId, uint32 nonce, bytes32 termsHash) external {
        Job storage job = _existingJob(jobId);
        _requireStatus(jobId, job, Status.OFFERED);
        address sender = _msgSender();
        if (sender != job.worker) revert NotOfferedWorker(jobId);
        _requireBeforeStart(jobId, job);
        _requireOfferNonce(jobId, job, nonce);
        if (termsHash != job.termsHash) revert TermsHashMismatch(jobId, job.termsHash, termsHash);
        if (!isEmployer[job.employer]) revert NotEmployer(job.employer);

        job.status = Status.HIRED;
        emit WorkerHired(jobId, job.employer, sender, nonce, termsHash);
    }

    // ---------------------------------------------------------------------
    // Pre-hire closing (refund to employer; no role check)
    // ---------------------------------------------------------------------

    function cancelJob(uint256 jobId) external nonReentrant {
        Job storage job = _existingJob(jobId);
        if (_msgSender() != job.employer) revert NotJobEmployer(jobId);
        _requirePreHire(jobId, job);
        _requireBeforeStart(jobId, job);

        _closePreHire(jobId, job, CompletionType.CANCELLED_BY_EMPLOYER);
    }

    function expireJob(uint256 jobId) external nonReentrant {
        Job storage job = _existingJob(jobId);
        if (_msgSender() != job.employer) revert NotJobEmployer(jobId);
        _requirePreHire(jobId, job);
        if (block.timestamp < job.workStart) revert WorkNotStarted(jobId);

        _closePreHire(jobId, job, CompletionType.EXPIRED);
    }

    // ---------------------------------------------------------------------
    // Mutual cancellation after hiring (before work start only; no role check)
    // ---------------------------------------------------------------------

    /// @notice Either party requests cancellation. The request cannot be withdrawn by the requester.
    ///         Only one request can be pending per job. It becomes void once work starts.
    function requestCancellation(uint256 jobId) external {
        Job storage job = _existingJob(jobId);
        _requireParty(jobId, job);
        _requireStatus(jobId, job, Status.HIRED);
        _requireBeforeStart(jobId, job);
        if (job.cancelRequester != address(0)) revert CancellationAlreadyPending(jobId);

        uint64 nonce = job.cancelNonce + 1;
        job.cancelNonce = nonce;
        address requester = _msgSender();
        job.cancelRequester = requester;
        emit CancellationRequested(jobId, requester, nonce);
    }

    /// @notice The counterparty agrees to request `nonce`: the job is cancelled and the full wage is refunded to the employer.
    /// @dev `nonce` must match the pending request, so a response meant for an earlier request cannot apply to a newer one.
    function agreeCancellation(uint256 jobId, uint64 nonce) external nonReentrant {
        Job storage job = _existingJob(jobId);
        _requireCancellationCounterparty(jobId, job, nonce);

        _finalize(jobId, job, Status.CANCELLED, CompletionType.CANCELLED_MUTUAL, job.employer);
    }

    /// @notice The counterparty rejects: the request is cleared and the job stays HIRED. Either party may request again.
    function rejectCancellation(uint256 jobId, uint64 nonce) external {
        Job storage job = _existingJob(jobId);
        _requireCancellationCounterparty(jobId, job, nonce);

        address requester = job.cancelRequester;
        job.cancelRequester = address(0);
        emit CancellationRejected(jobId, requester, _msgSender(), nonce);
    }

    // ---------------------------------------------------------------------
    // Completion and payment (HIRED only, so a future DISPUTED job is excluded)
    // ---------------------------------------------------------------------

    /// @notice Employer approves completion within [workEnd, deadline); the full wage goes to the worker.
    function approveCompletion(uint256 jobId) external nonReentrant {
        Job storage job = _existingJob(jobId);
        if (_msgSender() != job.employer) revert NotJobEmployer(jobId);
        _requireStatus(jobId, job, Status.HIRED);
        if (block.timestamp < job.workEnd) revert WorkNotEnded(jobId);
        if (block.timestamp >= _deadline(job)) revert DeadlinePassed(jobId);

        _finalize(jobId, job, Status.PAID, CompletionType.NORMAL, job.worker);
    }

    /// @notice Worker claims the full wage once the deadline passes without approval or dispute.
    function claimPayment(uint256 jobId) external nonReentrant {
        Job storage job = _existingJob(jobId);
        if (_msgSender() != job.worker) revert NotJobWorker(jobId);
        _requireStatus(jobId, job, Status.HIRED);
        if (block.timestamp < _deadline(job)) revert DeadlineNotReached(jobId);

        _finalize(jobId, job, Status.PAID, CompletionType.TIMEOUT, job.worker);
    }

    // ---------------------------------------------------------------------
    // Dispute (employer only) and mutually agreed settlement (no admin involvement)
    // ---------------------------------------------------------------------

    /// @notice Employer disputes the job within [workStart, deadline). Funds are frozen: approval,
    ///         timeout claim and cancellation are no longer possible; only an agreed settlement closes it.
    /// @dev No reason or evidence is stored on-chain.
    function raiseDispute(uint256 jobId) external {
        Job storage job = _existingJob(jobId);
        if (_msgSender() != job.employer) revert NotJobEmployer(jobId);
        _requireStatus(jobId, job, Status.HIRED);
        if (block.timestamp < job.workStart) revert WorkNotStarted(jobId);
        if (block.timestamp >= _deadline(job)) revert DeadlinePassed(jobId);

        job.status = Status.DISPUTED;
        job.cancelRequester = address(0); // already void after work start; cleared for clarity
        emit DisputeRaised(jobId, job.employer, job.worker);
    }

    /// @notice Either party proposes a settlement. Proposing counts as the proposer's consent.
    ///         Only one proposal can be pending per job; no expiry and no limit on re-proposals.
    function proposeSettlement(uint256 jobId, SettlementOutcome outcome) external {
        Job storage job = _existingJob(jobId);
        _requireParty(jobId, job);
        _requireStatus(jobId, job, Status.DISPUTED);
        if (outcome == SettlementOutcome.NONE) revert InvalidOutcome();
        if (job.proposedOutcome != SettlementOutcome.NONE) revert SettlementAlreadyPending(jobId);

        uint64 nonce = job.settlementNonce + 1;
        job.settlementNonce = nonce;
        address proposer = _msgSender();
        job.proposer = proposer;
        job.proposedOutcome = outcome;
        emit SettlementProposed(jobId, proposer, nonce, outcome);
    }

    /// @notice The proposer's counterparty agrees to proposal `nonce`; the settlement executes in this transaction.
    /// @dev `outcome` must equal the pending outcome, so the caller cannot agree to something it did not see.
    function agreeSettlement(uint256 jobId, uint64 nonce, SettlementOutcome outcome) external nonReentrant {
        Job storage job = _existingJob(jobId);
        _requireSettlementCounterparty(jobId, job, nonce);
        if (outcome != job.proposedOutcome) revert SettlementOutcomeMismatch(jobId, job.proposedOutcome, outcome);

        if (outcome == SettlementOutcome.PAY_WORKER) {
            _finalize(jobId, job, Status.PAID, CompletionType.DISPUTE_PAID, job.worker);
        } else {
            _finalize(jobId, job, Status.REFUNDED, CompletionType.DISPUTE_REFUNDED, job.employer);
        }
    }

    /// @notice The proposer's counterparty rejects proposal `nonce`. The job stays DISPUTED.
    function rejectSettlement(uint256 jobId, uint64 nonce) external {
        Job storage job = _existingJob(jobId);
        _requireSettlementCounterparty(jobId, job, nonce);

        address proposer = job.proposer;
        _clearSettlement(job);
        emit SettlementRejected(jobId, proposer, _msgSender(), nonce);
    }

    /// @notice The proposer withdraws its pending proposal `nonce`. The job stays DISPUTED.
    function withdrawSettlement(uint256 jobId, uint64 nonce) external {
        Job storage job = _existingJob(jobId);
        _requireStatus(jobId, job, Status.DISPUTED);
        if (job.proposedOutcome == SettlementOutcome.NONE) revert NoPendingSettlement(jobId);
        address sender = _msgSender();
        if (sender != job.proposer) revert NotSettlementProposer(jobId);
        if (nonce != job.settlementNonce) revert SettlementNonceMismatch(jobId, job.settlementNonce, nonce);

        _clearSettlement(job);
        emit SettlementWithdrawn(jobId, sender, nonce);
    }

    // ---------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------

    /// @notice Returns the job. A non-existent job returns a zeroed struct with status NONE.
    /// @dev `cancelRequester` is the stored value; use pendingCancellationRequester() for the effective one.
    function getJob(uint256 jobId) external view returns (Job memory) {
        return _jobs[jobId];
    }

    /// @notice workEnd + DISPUTE_WINDOW. Approval is allowed before it, the timeout claim at or after it.
    /// @dev Computed in uint256 so it cannot overflow for any uint64 workEnd.
    function paymentDeadline(uint256 jobId) external view returns (uint256) {
        return _deadline(_existingJob(jobId));
    }

    /// @notice The requester of a cancellation that can still be answered, or address(0)
    ///         if there is none (not HIRED, no request, or work already started).
    function pendingCancellationRequester(uint256 jobId) external view returns (address) {
        Job storage job = _jobs[jobId];
        if (job.status != Status.HIRED || block.timestamp >= job.workStart) return address(0);
        return job.cancelRequester;
    }

    /// @notice The pending settlement proposal of a DISPUTED job, or zero values if there is none.
    function pendingSettlement(uint256 jobId)
        external
        view
        returns (address proposer, uint64 nonce, SettlementOutcome outcome)
    {
        Job storage job = _jobs[jobId];
        if (job.status != Status.DISPUTED || job.proposedOutcome == SettlementOutcome.NONE) {
            return (address(0), 0, SettlementOutcome.NONE);
        }
        return (job.proposer, job.settlementNonce, job.proposedOutcome);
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

    function _requireParty(uint256 jobId, Job storage job) private view {
        address sender = _msgSender();
        if (sender != job.employer && sender != job.worker) revert NotJobParty(jobId);
    }

    /// @dev While OFFERED, offerNonce is the version of the current offer.
    function _requireOfferNonce(uint256 jobId, Job storage job, uint32 nonce) private view {
        if (nonce != job.offerNonce) revert OfferNonceMismatch(jobId, job.offerNonce, nonce);
    }

    /// @dev Shared checks for answering a cancellation request: HIRED, before start,
    ///      a pending request exists, the caller is the requester's counterparty, and the nonce matches.
    function _requireCancellationCounterparty(uint256 jobId, Job storage job, uint64 nonce) private view {
        _requireParty(jobId, job);
        _requireStatus(jobId, job, Status.HIRED);
        _requireBeforeStart(jobId, job);
        address requester = job.cancelRequester;
        if (requester == address(0)) revert NoPendingCancellation(jobId);
        if (_msgSender() == requester) revert NotCancellationCounterparty(jobId);
        if (nonce != job.cancelNonce) revert CancellationNonceMismatch(jobId, job.cancelNonce, nonce);
    }

    /// @dev Shared checks for answering a settlement proposal: DISPUTED, a proposal is pending,
    ///      the caller is the proposer's counterparty, and the nonce matches.
    function _requireSettlementCounterparty(uint256 jobId, Job storage job, uint64 nonce) private view {
        _requireParty(jobId, job);
        _requireStatus(jobId, job, Status.DISPUTED);
        if (job.proposedOutcome == SettlementOutcome.NONE) revert NoPendingSettlement(jobId);
        if (_msgSender() == job.proposer) revert NotSettlementCounterparty(jobId);
        if (nonce != job.settlementNonce) revert SettlementNonceMismatch(jobId, job.settlementNonce, nonce);
    }

    function _clearSettlement(Job storage job) private {
        job.proposer = address(0);
        job.proposedOutcome = SettlementOutcome.NONE;
    }

    /// @dev uint256 arithmetic: no overflow even for workEnd = type(uint64).max.
    function _deadline(Job storage job) private view returns (uint256) {
        return uint256(job.workEnd) + DISPUTE_WINDOW;
    }

    function _closePreHire(uint256 jobId, Job storage job, CompletionType completionType) private {
        job.worker = address(0); // an unaccepted offer is not a hire
        _finalize(jobId, job, Status.CANCELLED, completionType, job.employer);
    }

    /// @dev Single exit point for funds. Effects before interaction: the final state is written
    ///      and JobFinalized emitted before tokens move. `recipient` is always the job's employer or worker.
    ///      The actor is _msgSender(): the request signer when relayed, the direct caller otherwise.
    function _finalize(
        uint256 jobId,
        Job storage job,
        Status finalStatus,
        CompletionType completionType,
        address recipient
    ) private {
        job.status = finalStatus;
        job.completionType = completionType;
        job.cancelRequester = address(0);
        _clearSettlement(job); // nonces are kept as history

        uint256 amount = job.wage;
        emit JobFinalized(jobId, job.employer, job.worker, finalStatus, completionType, recipient, amount, _msgSender());
        token.safeTransfer(recipient, amount);
    }
}
