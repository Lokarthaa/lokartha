// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Vm} from "forge-std/Vm.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {KoperasiPool, WithdrawalState} from "../../src/KoperasiPool.sol";
import {KoperasiPoolFactory} from "../../src/KoperasiPoolFactory.sol";
import {MockIDRX} from "../../src/MockIDRX.sol";
import {PoolGovernance} from "../../src/PoolGovernance.sol";
import {ApproveInput, Loan} from "../../src/interfaces/IKoperasiPool.sol";
import {IPoolRegistry} from "../../src/interfaces/IPoolRegistry.sol";
import {IRoleRegistry} from "../../src/interfaces/IRoleRegistry.sol";
import {
    Action,
    ChangeKind,
    Grade,
    Limits,
    LoanStatus,
    MintKind,
    PoolParams,
    Roles,
    Score,
    SignedApproval,
    SignerRole,
    Signers
} from "../../src/types/LokarthaTypes.sol";
import {Fixture} from "../utils/Fixture.sol";

/// @dev Ghost record of one loan: what the handler passed to `approve` and what it observed since.
struct LoanGhost {
    uint8 pool;
    bool tracked;
    bool legitApproved;
    bool scoreSigned;
    bool officerApproved;
    bool managerRequired;
    bool managerApproved;
    bool everActive;
    Grade grade;
    LoanStatus last;
    uint16 maxLoanBps;
    uint256 principal;
    uint256 poolValueAtApprove;
    uint256 paid;
    uint256 interest;
    uint256 fee;
    uint256 feeCap;
}

/// @dev Ghost record of a withdrawal request, filled from the pool's and governance's events.
struct WithdrawalGhost {
    uint8 pool;
    bytes32 id;
    uint256 requestedAt;
    uint256 delay;
    uint256 executableAt;
    uint256 amount;
    address offRamp;
    address signerA;
    address signerB;
    SignerRole roleA;
    SignerRole roleB;
    bool executed;
    bool cancelled;
    uint256 executedAt;
    address recipient;
}

/// @dev Ghost record of a governance change proposal.
struct ChangeGhost {
    uint8 pool;
    bytes32 id;
    ChangeKind kind;
    uint256 proposedAt;
    uint256 executableAt;
    uint256 epoch;
    address signerA;
    address signerB;
    SignerRole roleA;
    SignerRole roleB;
    bool executed;
    bool cancelled;
    uint256 executedAt;
}

/// @dev Ghost record of a signer recovery proposal.
struct RecoveryGhost {
    uint8 pool;
    bytes32 id;
    uint8 targetSet;
    uint256 proposedAt;
    uint256 executableAt;
    bool executed;
    bool cancelled;
    uint256 executedAt;
}

/// @dev One `ApprovalUsed` event seen in the current action.
struct ApprovalSeen {
    address emitter;
    address signer;
    uint8 action;
    bytes32 subject;
}

/// @dev Terms the handler wants for a loan.
struct Terms {
    Grade grade;
    uint8 termMonths;
    uint256 rec;
    uint256 principal;
}

/// @dev Who signs an approval, for which contracts and with which nonce.
struct Signing {
    address gov;
    address pool;
    uint256 pk;
    uint256 nonce;
}

/// @dev Everything an `approve` call takes.
struct ApproveCall {
    ApproveInput input;
    Score score;
    bytes scoreSig;
    bytes32[] ids;
    SignedApproval[] approvals;
}

/// @title PoolHandler
/// @notice Invariant-test handler. Drives two real pools through every public action as every privileged actor
///         (OPERATOR, ADMIN, BRIDGE, PAUSER, stranger), with valid and with broken approvals. Each call goes through a
///         low-level call and an oracle: a call the oracle calls legitimate must succeed, a call it calls illegitimate
///         must revert. Violations, unexpected reverts and every token movement out of the pools are recorded as ghost
///         state that {PoolInvariants} asserts on.
contract PoolHandler is Fixture {
    // -- constants ---------------------------------------------------------------------------

    uint256 internal constant START_TIME = 1_800_000_000;
    bytes4 internal constant PANIC = 0x4e487b71;

    uint256 internal constant MASK_SUBMITTED = 1 << uint8(LoanStatus.Submitted);
    uint256 internal constant MASK_REVIEW = 1 << uint8(LoanStatus.UnderReview);
    uint256 internal constant MASK_APPROVED = 1 << uint8(LoanStatus.Approved);
    uint256 internal constant MASK_ACTIVE = 1 << uint8(LoanStatus.Active);
    uint256 internal constant MASK_RESTRUCTURED = 1 << uint8(LoanStatus.Restructured);
    uint256 internal constant MASK_DEFAULTED = 1 << uint8(LoanStatus.Defaulted);
    uint256 internal constant MASK_WRITTEN_OFF = 1 << uint8(LoanStatus.WrittenOff);
    uint256 internal constant MASK_LIVE = MASK_ACTIVE | MASK_RESTRUCTURED;

    /// @dev Violation categories, see {violations}.
    uint8 public constant CAT_AUTH = 0;
    uint8 public constant CAT_REUSE = 1;
    uint8 public constant CAT_STATE = 2;
    uint8 public constant CAT_PAUSE = 3;
    uint8 public constant CAT_APPROVE = 4;
    uint8 public constant CAT_WITHDRAW = 5;
    uint8 public constant CAT_GOV = 6;

    bytes32 private constant T_TRANSFER = keccak256("Transfer(address,address,uint256)");
    bytes32 private constant T_POOL_MINT = keccak256("PoolMint(address,uint256,uint8,bytes32,bytes32)");
    bytes32 private constant T_BURN = keccak256("OffRampBurn(address,address,uint256,bytes32)");
    bytes32 private constant T_SCORE = keccak256("ScoreConsumed(bytes32,uint256,address)");
    bytes32 private constant T_LOANID = keccak256("LoanIdConsumed(bytes32,address)");
    bytes32 private constant T_ATTEST = keccak256("AttestationRecorded(bytes32,bytes32,bytes32,uint64,uint8)");
    bytes32 private constant T_REPAID = keccak256("LoanRepaid(bytes32,uint256,uint256,uint256,uint256,bytes32)");
    bytes32 private constant T_DISBURSED = keccak256("LoanDisbursed(bytes32,uint256,uint256,bytes32)");
    bytes32 private constant T_WD_REQ = keccak256("WithdrawalRequested(bytes32,uint256,bytes32,uint256)");
    bytes32 private constant T_WD_EXEC = keccak256("WithdrawalExecuted(bytes32,uint256,address)");
    bytes32 private constant T_WD_CANCEL = keccak256("WithdrawalCancelled(bytes32,address)");
    bytes32 private constant T_APPROVAL_USED = keccak256("ApprovalUsed(address,uint8,bytes32,uint256)");
    bytes32 private constant T_CHG_PROPOSED = keccak256("ChangeProposed(bytes32,uint8,bytes,uint256)");
    bytes32 private constant T_CHG_EXECUTED = keccak256("ChangeExecuted(bytes32)");
    bytes32 private constant T_CHG_CANCELLED = keccak256("ChangeCancelled(bytes32,address)");
    bytes32 private constant T_OFFRAMP_SET = keccak256("OffRampSet(address)");
    bytes32 private constant T_REC_PROPOSED = keccak256("RecoveryProposed(bytes32,uint256)");
    bytes32 private constant T_REC_EXECUTED = keccak256("RecoveryExecuted(bytes32)");
    bytes32 private constant T_REC_CANCELLED = keccak256("RecoveryCancelled(bytes32,address)");

    // -- system under test ---------------------------------------------------------------------

    KoperasiPool[2] internal pools;
    PoolGovernance[2] internal govs;
    /// @dev Signer keys per signer set (A, B) and role (officer, manager, supervisor).
    uint256[3][2] internal setPk;
    address[3][2] internal setAddr;
    /// @dev Signer set registered in each pool's governance.
    uint8[2] public activeSet;
    /// @dev Number of executed recoveries per pool.
    uint256[2] public epoch;
    address[3] internal offRampCands;
    address[5] internal actors;

    // -- ghost state ------------------------------------------------------------------------------

    bytes32[] internal allLoans;
    mapping(uint256 pool => bytes32[]) internal loansOf;
    mapping(bytes32 loanId => LoanGhost) internal lg;
    /// @dev `seenTransition[from][to]`: a loan status transition was observed.
    bool[11][11] public seenTransition;

    WithdrawalGhost[] internal wds;
    mapping(bytes32 key => uint256 indexPlusOne) internal wdIdx;
    ChangeGhost[] internal chs;
    mapping(bytes32 key => uint256 indexPlusOne) internal chIdx;
    RecoveryGhost[] internal recs;
    mapping(bytes32 key => uint256 indexPlusOne) internal recIdx;

    uint256[2] public mintedIn;
    uint256[2] public totalOut;
    uint256[2] public rampOut;
    uint256[2] public feeOut;
    uint256[2] public otherOut;
    uint256[2] public disbursedTotal;
    uint256[2] public withdrawnTotal;
    uint256[2] public feeTotal;
    mapping(uint256 pool => mapping(address to => uint256)) public outTo;
    mapping(uint256 pool => mapping(address to => bool)) internal outSeen;
    mapping(uint256 pool => address[]) internal outRecipients;
    /// @dev Off-ramps ever registered in a pool's governance (initial one plus every executed SetOffRamp).
    mapping(uint256 pool => mapping(address ramp => bool)) public offRampEver;

    mapping(bytes32 ref => bool) internal refSeen;
    bytes32[] internal usedRefs;
    mapping(uint256 nonce => bool) internal scoreNonceSeen;
    uint256 public lastScoreNonce;
    mapping(bytes32 loanId => bool) internal loanIdSeen;
    mapping(bytes32 id => bool) internal nullifierSeen;
    mapping(address gov => mapping(address signer => mapping(uint256 nonce => bool))) internal nonceSeen;
    mapping(address gov => mapping(address signer => uint256)) public lastUsedNonce;

    ApprovalSeen[] internal tmpApprovals;
    int256[2] internal repayDelta;
    uint256[2] internal snapValue;

    uint256 internal refCounter;
    uint256 internal loanCounter;

    bool public poolValueViolation;
    bool public feeViolation;
    bool public staleChangeExecuted;
    bool public unknownExecution;
    bool public doubleExecution;
    bool public nonceReuse;
    bool public refReuse;
    bool public nullifierReuse;
    bool public loanIdReuse;
    bool public nonMintInflow;
    bool public badOutflow;
    /// @dev A loan was disbursed after its approval expired or above the pool share of the disbursement time.
    bool public disbursedStale;
    /// @dev A SetOffRamp or SetWithdrawalAccount change was proposed within the cooldown after a recovery.
    bool public payoutProposedInCooldown;
    /// @dev Time of the last executed recovery per pool, zero when none.
    uint256[2] public lastRecoveryAt;

    mapping(uint8 category => uint256) public violations;
    string public lastViolation;
    uint256 public unexpectedReverts;
    string public lastUnexpected;
    uint256 public panicCount;
    uint256 public repayFailures;
    uint256 public pausedRepayFailures;
    uint256 public repaysWhilePaused;
    uint256 public cancelFailures;
    uint256 public cancelWhilePausedFailures;
    uint256 public cancelsWhilePaused;
    uint256 public skipped;
    mapping(string action => uint256) public okCount;
    mapping(string action => uint256) public revertCount;
    string[] internal names;
    mapping(string action => bool) internal nameKnown;
    mapping(bytes4 selector => uint256) public revertSelectorCount;
    bytes4[] internal revertSelectors;

    constructor() {
        vm.warp(START_TIME);
        deployAll();
        pools[0] = koperasiPool;
        govs[0] = poolGovernance;
        PoolParams memory feeParams = defaultParams();
        feeParams.serviceFeeBps = 500;
        (KoperasiPool pool1, PoolGovernance gov1) = createPool(keccak256("koperasi-2"), feeParams);
        pools[1] = pool1;
        govs[1] = gov1;

        setPk[0] = [officerPk, managerPk, supervisorPk];
        setAddr[0] = [officer, manager, supervisor];
        (address managerB, uint256 managerBPk) = makeAddrAndKey("managerB");
        (address supervisorB, uint256 supervisorBPk) = makeAddrAndKey("supervisorB");
        setPk[1] = [officer2Pk, managerBPk, supervisorBPk];
        setAddr[1] = [officer2, managerB, supervisorB];

        offRampCands = [offRampAddr, makeAddr("offRamp2"), makeAddr("offRamp3")];
        actors = [operatorAddr, adminAddr, bridgeAddr, pauserAddr, stranger];
        for (uint256 i; i < 2; ++i) {
            offRampEver[i][offRampAddr] = true;
        }
        for (uint256 a; a < 5; ++a) {
            deal(address(token), actors[a], 1_000_000_000, true);
        }

        _depositTo(0, 5_000_000_000);
        _depositTo(1, 3_000_000_000);
    }

    // =============================================================================================
    // Actions: money in
    // =============================================================================================

    /// @notice Bridge mint of a deposit into a pool.
    function deposit(uint256 poolSeed, uint256 amount) external {
        _depositTo(poolSeed % 2, bound(amount, 1, 3_000_000_000));
    }

    function _depositTo(uint256 i, uint256 amount) internal {
        _begin();
        bytes32 ref = _freshRef("deposit");
        (bool ok, bytes4 sel) = _call(
            bridgeAddr,
            address(token),
            abi.encodeCall(MockIDRX.mintToPool, (address(pools[i]), amount, MintKind.Deposit, ref, bytes32(0)))
        );
        _settle("deposit", CAT_AUTH, ok, sel, true, _none());
        _end(i, ok ? int256(amount) : int256(0));
    }

    /// @notice Bridge mint of a repayment, bounded to what the loan still owes. Must always succeed, paused or not.
    function repay(uint256 poolSeed, uint256 loanSeed, uint256 amountSeed, uint256 modeSeed) external {
        // Three repayments in four go to pool 1, the pool that charges a service fee.
        uint256 i = poolSeed % 4 == 0 ? 0 : 1;
        _begin();
        bytes32 id = _pickOrPrepare(i, loanSeed, MASK_LIVE | MASK_DEFAULTED | MASK_WRITTEN_OFF, 2, modeSeed);
        Loan memory loan = pools[i].getLoan(id);
        if (id == 0 || loan.totalDue == loan.paid) {
            _end(i, 0);
            return _skip();
        }
        uint256 remaining = loan.totalDue - loan.paid;
        uint256 mode = modeSeed % 6;
        uint256 amount;
        if (mode == 0) amount = loan.monthlyInstallment < remaining ? loan.monthlyInstallment : remaining;
        else if (mode == 1 || mode == 3) amount = bound(amountSeed, 1, remaining);
        else if (mode == 2 || mode == 4) amount = remaining;
        else amount = remaining + 1;

        bool paused = pools[i].paused();
        (bool ok, bytes4 sel) = _call(
            bridgeAddr,
            address(token),
            abi.encodeCall(MockIDRX.mintToPool, (address(pools[i]), amount, MintKind.Repayment, _freshRef("repay"), id))
        );
        if (paused) ++repaysWhilePaused;
        if (amount <= remaining && !ok) {
            ++repayFailures;
            if (paused) ++pausedRepayFailures;
        }
        _settle("repay", CAT_STATE, ok, sel, amount <= remaining, _a(KoperasiPool.RepaymentExceedsDue.selector));
        _end(i, 0);
    }

    /// @notice Bridge burns tokens of a pool's off-ramp or fee recipient (an off-ramp redemption).
    function burnOffRamp(uint256 poolSeed, uint256 holderSeed, uint256 amountSeed) external {
        uint256 i = poolSeed % 2;
        address holder = holderSeed % 2 == 0 ? govs[i].offRamp() : pools[i].feeRecipient();
        uint256 balance = token.balanceOf(holder);
        if (balance == 0) return _skip();
        uint256 amount = bound(amountSeed, 1, balance);
        _begin();
        (bool ok, bytes4 sel) = _call(
            bridgeAddr,
            address(token),
            abi.encodeCall(MockIDRX.burnFrom, (address(pools[i]), holder, amount, _freshRef("burn")))
        );
        _settle("burnOffRamp", CAT_AUTH, ok, sel, true, _none());
        _end(i, 0);
    }

    // =============================================================================================
    // Actions: loan origination
    // =============================================================================================

    /// @notice Submit, review, approve with a valid score and valid approvals, then confirm terms or cancel.
    function originate(
        uint256 poolSeed,
        uint256 gradeSeed,
        uint256 recSeed,
        uint256 principalSeed,
        uint256 monthsSeed,
        uint256 modeSeed
    ) external {
        uint256 i = poolSeed % 2;
        (Terms memory t, bool feasible) = _terms(i, gradeSeed, recSeed, principalSeed, monthsSeed);
        if (!feasible) return _skip();

        _begin();
        bytes32 id = _freshLoanId();
        if (_submit(i, id) && _review(i, id) && _approve(i, id, t, 0)) {
            uint256 mode = modeSeed % 5;
            if (mode <= 2) _confirm(i, id);
            else if (mode == 4) _cancelApproved(i, id, 0, operatorAddr);
        }
        _end(i, 0);
    }

    /// @notice Approve with one deliberate flaw (broken approval, score, terms or status). Must always revert.
    function attackApprove(
        uint256 poolSeed,
        uint256 flawSeed,
        uint256 gradeSeed,
        uint256 recSeed,
        uint256 principalSeed,
        uint256 monthsSeed
    ) external {
        uint256 i = poolSeed % 2;
        (Terms memory t, bool feasible) = _terms(i, gradeSeed, recSeed, principalSeed, monthsSeed);
        if (!feasible) return _skip();
        uint256[21] memory flaws = [uint256(1), 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22];
        uint256 flaw = flaws[flawSeed % 21];

        _begin();
        bytes32 id = _freshLoanId();
        if (_submit(i, id) && (flaw == 21 || _review(i, id))) _approve(i, id, t, flaw);
        _end(i, 0);
    }

    /// @notice Reject a submitted or under-review loan (a fresh one when none exists).
    function rejectLoan(uint256 poolSeed, uint256 loanSeed, uint256 modeSeed) external {
        uint256 i = poolSeed % 2;
        _begin();
        bytes32 id = _pick(i, loanSeed, MASK_SUBMITTED | MASK_REVIEW);
        if (id == 0 || modeSeed % 5 == 0) {
            id = _pickAny(i, loanSeed);
            if (id == 0 || modeSeed % 2 == 0) {
                id = _freshLoanId();
                if (!_submit(i, id)) return _end(i, 0);
                if (modeSeed % 3 != 0 && !_review(i, id)) return _end(i, 0);
            }
        }
        _runReject(i, id, modeSeed);
        _end(i, 0);
    }

    function _runReject(uint256 i, bytes32 id, uint256 modeSeed) internal {
        bytes32 decision = keccak256(abi.encode("reject", id));
        (SignedApproval memory ap, bytes4 asel) =
            _officerApproval(i, Action.Reject, id, keccak256(abi.encode(decision)), _flawOf(modeSeed / 7));
        LoanStatus st = pools[i].getLoan(id).status;
        _officerOp(
            "reject",
            i,
            _actorFor(modeSeed),
            abi.encodeCall(KoperasiPool.reject, (id, decision, ap)),
            st == LoanStatus.Submitted || st == LoanStatus.UnderReview,
            asel,
            _a(KoperasiPool.InvalidStatus.selector)
        );
        _obs(id);
    }

    /// @notice Borrower confirmation of the terms of an approved loan, also as the wrong caller and twice.
    function confirmTerms(uint256 poolSeed, uint256 loanSeed, uint256 modeSeed) external {
        uint256 i = poolSeed % 2;
        bytes32 id = _pick(i, loanSeed, MASK_APPROVED);
        if (id == 0 || modeSeed % 4 == 0) id = _pickAny(i, loanSeed);
        if (id == 0) return _skip();
        _begin();
        Loan memory loan = pools[i].getLoan(id);
        address actor = _actorFor(modeSeed);
        bool eligible = loan.status == LoanStatus.Approved && loan.termsCommitment == bytes32(0);
        bytes4[] memory al = actor != operatorAddr
            ? _a(KoperasiPool.NotOperator.selector)
            : _a(KoperasiPool.InvalidStatus.selector, KoperasiPool.TermsAlreadyConfirmed.selector);
        (bool ok, bytes4 sel) = _call(
            actor,
            address(pools[i]),
            abi.encodeCall(KoperasiPool.confirmTerms, (id, keccak256(abi.encode("terms", id))))
        );
        _settle("confirmTerms", CAT_STATE, ok, sel, actor == operatorAddr && eligible, al);
        _obs(id);
        _end(i, 0);
    }

    /// @notice Cancel an approved loan before disbursement.
    function cancelLoan(uint256 poolSeed, uint256 loanSeed, uint256 modeSeed) external {
        uint256 i = poolSeed % 2;
        _begin();
        bytes32 id = _pickOrPrepare(i, loanSeed, MASK_APPROVED, 1, modeSeed);
        if (id == 0 || modeSeed % 5 == 0) id = _pickAny(i, loanSeed);
        if (id != 0) {
            _cancelApproved(i, id, (modeSeed / 3) % 12 > 6 ? 0 : (modeSeed / 3) % 12, _actorFor(modeSeed / 5));
        } else {
            _skip();
        }
        _end(i, 0);
    }

    /// @notice Disburse as OPERATOR or as any other actor, on any loan. Only an approved, confirmed loan with enough
    ///         idle cash and an unpaused pool may succeed, and only for the OPERATOR.
    function disburse(uint256 poolSeed, uint256 loanSeed, uint256 actorSeed) external {
        uint256 i = poolSeed % 2;
        _begin();
        bytes32 id =
            actorSeed % 4 == 0 ? _pickAny(i, loanSeed) : _pickOrPrepare(i, loanSeed, MASK_APPROVED, 1, actorSeed);
        if (id != 0) _runDisburse(i, id, actorSeed % 5 == 1 ? _nonOperator(actorSeed) : operatorAddr);
        else _skip();
        _end(i, 0);
    }

    /// @dev Disburses `id` as `actor` and settles the call against the oracle. Returns whether it succeeded.
    function _runDisburse(uint256 i, bytes32 id, address actor) internal returns (bool ok) {
        Loan memory loan = pools[i].getLoan(id);
        bool paused = pools[i].paused();
        // An approval older than the TTL, or one that no longer fits the pool share of now, must not be disbursed.
        bool fresh = vm.getBlockTimestamp() <= loan.approvedAt + Limits.APPROVAL_TTL;
        uint256 value = pools[i].poolValue();
        bool withinShare = loan.principal * Limits.BPS <= value * govs[i].getParams().maxLoanBps;
        bool legit = actor == operatorAddr && loan.status == LoanStatus.Approved && loan.termsCommitment != bytes32(0)
            && !paused && fresh && pools[i].idleCash() >= loan.principal && withinShare;
        bytes4[] memory al = actor != operatorAddr
            ? _a(KoperasiPool.NotOperator.selector)
            : _a(
                KoperasiPool.Paused.selector,
                KoperasiPool.InvalidStatus.selector,
                KoperasiPool.TermsNotConfirmed.selector,
                KoperasiPool.InsufficientIdleCash.selector,
                KoperasiPool.ApprovalExpired.selector,
                KoperasiPool.LoanExceedsPoolShare.selector
            );
        bytes4 sel;
        (ok, sel) = _call(actor, address(pools[i]), abi.encodeCall(KoperasiPool.disburse, (id, _freshRef("payout"))));
        _settle("disburse", paused && actor == operatorAddr ? CAT_PAUSE : CAT_AUTH, ok, sel, legit, al);
        if (ok && (!fresh || !withinShare)) disbursedStale = true;
        _obs(id);
    }

    // =============================================================================================
    // Actions: servicing
    // =============================================================================================

    /// @notice Restructure a late loan (time is moved into the 1 to 90 days window first), or try it out of window.
    function restructure(uint256 poolSeed, uint256 loanSeed, uint256 monthsSeed, uint256 modeSeed) external {
        uint256 i = poolSeed % 2;
        _begin();
        bytes32 id = _pickOrPrepare(i, loanSeed, MASK_LIVE, 2, modeSeed);
        if (id == 0) {
            _end(i, 0);
            return _skip();
        }
        if (modeSeed % 3 != 0) _warpIntoWindow(i, id, monthsSeed);
        _runRestructure(i, id, uint8(bound(monthsSeed, 0, 40)), modeSeed);
        _end(i, 0);
    }

    function _runRestructure(uint256 i, bytes32 id, uint8 newMonths, uint256 modeSeed) internal {
        Loan memory loan = pools[i].getLoan(id);
        bytes32 reason = keccak256(abi.encode("reason", ++refCounter));
        uint256 pastDue = pools[i].daysPastDue(id);
        bool eligible = loan.restructureCount < Limits.MAX_RESTRUCTURES && pastDue >= 1
            && pastDue <= Limits.DEFAULT_AFTER_DAYS && newMonths >= Limits.MIN_MONTHS && newMonths <= Limits.MAX_MONTHS;
        (SignedApproval memory ap, bytes4 asel) =
            _officerApproval(i, Action.Restructure, id, keccak256(abi.encode(newMonths, reason)), _flawOf(modeSeed / 3));
        bool ok = _officerOp(
            "restructure",
            i,
            _actorFor(modeSeed / 5),
            abi.encodeCall(KoperasiPool.restructure, (id, newMonths, reason, ap)),
            eligible,
            asel,
            _a(
                KoperasiPool.InvalidTermMonths.selector,
                KoperasiPool.RestructureLimitReached.selector,
                KoperasiPool.RestructureNotAllowed.selector
            )
        );
        if (ok) _sameStatus(id, loan.status);
        _obs(id);
    }

    /// @notice Declare a loan defaulted (time is moved past 90 days first half of the time).
    function markDefault(uint256 poolSeed, uint256 loanSeed, uint256 modeSeed) external {
        uint256 i = poolSeed % 2;
        _begin();
        bytes32 id = _pickOrPrepare(i, loanSeed, MASK_LIVE, 2, modeSeed);
        if (id == 0) {
            _end(i, 0);
            return _skip();
        }
        if (modeSeed % 2 == 0) _warpPastDefault(i, id, modeSeed / 2);
        _runMarkDefault(i, id, _actorFor(modeSeed / 3), _flawOf(modeSeed / 7));
        _end(i, 0);
    }

    function _runMarkDefault(uint256 i, bytes32 id, address actor, uint256 flaw) internal returns (bool ok) {
        (SignedApproval memory ap, bytes4 asel) = _officerApproval(i, Action.MarkDefault, id, bytes32(0), flaw);
        ok = _officerOp(
            "markDefault",
            i,
            actor,
            abi.encodeCall(KoperasiPool.markDefault, (id, ap)),
            pools[i].daysPastDue(id) > Limits.DEFAULT_AFTER_DAYS,
            asel,
            _a(KoperasiPool.DefaultNotReached.selector)
        );
        _obs(id);
    }

    /// @notice Write down principal of a defaulted loan; also out of status and over the remaining principal.
    function writeDown(uint256 poolSeed, uint256 loanSeed, uint256 amountSeed, uint256 modeSeed) external {
        uint256 i = poolSeed % 2;
        _begin();
        bytes32 id = _pickOrPrepare(i, loanSeed, MASK_DEFAULTED | MASK_WRITTEN_OFF, 3, modeSeed);
        if (id == 0 || modeSeed % 7 == 0) id = _pickAny(i, loanSeed);
        if (id == 0) {
            _end(i, 0);
            return _skip();
        }
        uint256 written = _runWriteDown(i, id, amountSeed, modeSeed);
        _end(i, -int256(written));
    }

    /// @dev Returns the amount written down, zero when the call reverted.
    function _runWriteDown(uint256 i, bytes32 id, uint256 amountSeed, uint256 modeSeed) internal returns (uint256) {
        Loan memory loan = pools[i].getLoan(id);
        uint256 amount = bound(amountSeed, 0, loan.principal - loan.principalRepaid - loan.writtenDown + 2);
        bool eligible = (loan.status == LoanStatus.Defaulted || loan.status == LoanStatus.WrittenOff) && amount >= 1
            && amount <= loan.principal - loan.principalRepaid - loan.writtenDown;
        (SignedApproval memory ap, bytes4 asel) =
            _officerApproval(i, Action.WriteDown, id, keccak256(abi.encode(amount)), _flawOf(modeSeed / 7));
        bool ok = _officerOp(
            "writeDown",
            i,
            _actorFor(modeSeed / 3),
            abi.encodeCall(KoperasiPool.writeDown, (id, amount, ap)),
            eligible,
            asel,
            _a(
                KoperasiPool.InvalidStatus.selector,
                KoperasiPool.ZeroAmount.selector,
                KoperasiPool.WriteDownExceedsPrincipal.selector
            )
        );
        if (ok) _sameStatus(id, loan.status);
        _obs(id);
        return ok ? amount : 0;
    }

    /// @dev Calls a pool function that needs an Officer approval and settles it against the oracle.
    function _officerOp(
        string memory name,
        uint256 i,
        address actor,
        bytes memory data,
        bool eligible,
        bytes4 asel,
        bytes4[] memory ineligible
    ) internal returns (bool ok) {
        bytes4 sel;
        (ok, sel) = _call(actor, address(pools[i]), data);
        _settle(
            name,
            CAT_STATE,
            ok,
            sel,
            actor == operatorAddr && eligible && asel == 0,
            _allowedFor(actor, eligible, asel, ineligible)
        );
    }

    // =============================================================================================
    // Actions: cash withdrawals
    // =============================================================================================

    /// @notice Request a cash withdrawal with Manager and Supervisor approvals, valid or broken.
    function requestWithdrawal(uint256 poolSeed, uint256 amountSeed, uint256 modeSeed) external {
        uint256 i = poolSeed % 2;
        uint256 idle = pools[i].idleCash();
        uint256 amount;
        if (modeSeed % 6 == 0) amount = idle + bound(amountSeed, 1, 1_000_000);
        else if (modeSeed % 6 == 1) amount = bound(amountSeed, 1, idle == 0 ? 1 : idle);
        else amount = bound(amountSeed, 1, idle / 3 + 1);
        bytes32 payoutRef = _freshRef("withdraw");
        if (modeSeed % 7 == 3 && wds.length != 0) payoutRef = wds[amountSeed % wds.length].id;

        _begin();
        uint256 flaw = (modeSeed / 7) % 16;
        bool ok = _runRequest(i, amount, payoutRef, flaw > 11 ? 0 : flaw, _actorFor(modeSeed / 11));
        _end(i, ok ? -int256(amount) : int256(0));
    }

    function _runRequest(uint256 i, uint256 amount, bytes32 payoutRef, uint256 flaw, address actor)
        internal
        returns (bool ok)
    {
        (SignedApproval[] memory aps, bytes4 asel) = _msApprovals(
            i, Action.Withdraw, payoutRef, keccak256(abi.encode(amount, govs[i].withdrawalAccountRef())), flaw
        );
        bool paused = pools[i].paused();
        bool legit = actor == operatorAddr && !paused && _refFresh(i, payoutRef) && amount >= 1
            && amount <= pools[i].idleCash() && asel == 0;
        bytes4[] memory al = actor != operatorAddr
            ? _a(KoperasiPool.NotOperator.selector)
            : _a(
                KoperasiPool.Paused.selector,
                KoperasiPool.PayoutRefAlreadyUsed.selector,
                KoperasiPool.InsufficientIdleCash.selector,
                asel
            );
        bytes4 sel;
        (ok, sel) =
            _call(actor, address(pools[i]), abi.encodeCall(KoperasiPool.requestWithdrawal, (amount, payoutRef, aps)));
        _settle("requestWithdrawal", paused ? CAT_PAUSE : CAT_WITHDRAW, ok, sel, legit, al);
    }

    function _refFresh(uint256 i, bytes32 ref) internal view returns (bool) {
        (,,, uint8 st) = pools[i].getWithdrawal(ref);
        return st == 0;
    }

    /// @notice Execute a withdrawal; time is moved to or just before its ready time. Also double and early execution.
    function executeWithdrawal(uint256 poolSeed, uint256 reqSeed, uint256 modeSeed) external {
        uint256 i = poolSeed % 2;
        _begin();
        // One time in four any request, even a finished or outdated one; otherwise one that can be paid.
        bytes32 id = modeSeed % 4 == 0 ? _pickWithdrawal(i, reqSeed, modeSeed % 5 != 0) : _pickFresh(i, reqSeed);
        int256 prepared;
        if (id == 0 && modeSeed % 4 != 0) {
            prepared = _prepareWithdrawal(i, reqSeed);
            id = _pickFresh(i, reqSeed);
        }
        if (id == 0) {
            _end(i, prepared);
            return _skip();
        }
        (,, uint256 executableAt, uint8 st) = pools[i].getWithdrawal(id);
        if (st == uint8(WithdrawalState.Pending)) {
            if (modeSeed % 7 == 3 && executableAt - 1 > vm.getBlockTimestamp()) {
                vm.warp(executableAt - 1);
            } else if (modeSeed % 2 == 0) {
                _warpTo(executableAt + bound(reqSeed, 0, 1 days));
            }
        }
        _runExecuteWithdrawal(i, id, _actorFor(modeSeed / 11));
        _end(i, prepared);
    }

    /// @dev Requests a valid withdrawal so there is one to act on. Returns the pool value change (negative).
    function _prepareWithdrawal(uint256 i, uint256 seed) internal returns (int256) {
        uint256 idle = pools[i].idleCash();
        if (idle == 0) return 0;
        uint256 amount = bound(seed, 1, idle / 3 + 1);
        bool ok = _runRequest(i, amount, _freshRef("withdraw"), 0, operatorAddr);
        _collect();
        return ok ? -int256(amount) : int256(0);
    }

    function _runExecuteWithdrawal(uint256 i, bytes32 id, address actor) internal {
        (, bytes32 accountRef, uint256 executableAt, uint8 st) = pools[i].getWithdrawal(id);
        bool paused = pools[i].paused();
        bool legit = actor == operatorAddr && st == uint8(WithdrawalState.Pending)
            && vm.getBlockTimestamp() >= executableAt && accountRef == govs[i].withdrawalAccountRef()
            && pools[i].withdrawalOffRamp(id) == govs[i].offRamp() && !paused;
        bytes4[] memory al = actor != operatorAddr
            ? _a(KoperasiPool.NotOperator.selector)
            : _a(
                KoperasiPool.Paused.selector,
                KoperasiPool.WithdrawalNotPending.selector,
                KoperasiPool.WithdrawalNotReady.selector,
                KoperasiPool.WithdrawalAccountChanged.selector,
                KoperasiPool.WithdrawalOffRampChanged.selector
            );
        (bool ok, bytes4 sel) = _call(actor, address(pools[i]), abi.encodeCall(KoperasiPool.executeWithdrawal, (id)));
        _settle("executeWithdrawal", paused ? CAT_PAUSE : CAT_WITHDRAW, ok, sel, legit, al);
    }

    /// @notice Cancel a pending withdrawal with the approval of any signer, from any caller. Must work while paused.
    function cancelWithdrawal(uint256 poolSeed, uint256 reqSeed, uint256 signerSeed, uint256 modeSeed) external {
        uint256 i = poolSeed % 2;
        _begin();
        bytes32 id = _pickWithdrawal(i, reqSeed, modeSeed % 9 != 0);
        int256 prepared;
        if (id == 0 && modeSeed % 4 != 0) {
            prepared = _prepareWithdrawal(i, reqSeed);
            id = _pickWithdrawal(i, reqSeed, true);
        }
        if (id == 0) {
            _end(i, prepared);
            return _skip();
        }
        (uint256 amount,,,) = pools[i].getWithdrawal(id);
        bool ok = _runCancelWithdrawal(i, id, signerSeed, modeSeed);
        _end(i, prepared + (ok ? int256(amount) : int256(0)));
    }

    function _runCancelWithdrawal(uint256 i, bytes32 id, uint256 signerSeed, uint256 modeSeed)
        internal
        returns (bool ok)
    {
        (SignedApproval memory ap, bytes4 asel) =
            _anySignerApproval(i, Action.CancelWithdrawal, id, signerSeed % 3, _flawOf(modeSeed / 9));
        address actor = _actorFor(modeSeed / 3);
        bool paused = pools[i].paused();
        (,,, uint8 st) = pools[i].getWithdrawal(id);
        // Any caller may submit a signer's approval; the approval, not the caller, is the authorization.
        bool legit = st == uint8(WithdrawalState.Pending) && asel == 0;
        bytes4[] memory al = _a(KoperasiPool.WithdrawalNotPending.selector, asel);
        bytes4 sel;
        (ok, sel) = _call(actor, address(pools[i]), abi.encodeCall(KoperasiPool.cancelWithdrawal, (id, ap)));
        if (legit) {
            if (paused) ++cancelsWhilePaused;
            if (!ok) {
                ++cancelFailures;
                if (paused) ++cancelWhilePausedFailures;
            }
        }
        _settle("cancelWithdrawal", CAT_WITHDRAW, ok, sel, legit, al);
    }

    // =============================================================================================
    // Actions: governance
    // =============================================================================================

    /// @notice Propose SetOffRamp, SetWithdrawalAccount or SetParams with Manager and Supervisor approvals.
    function proposeChange(uint256 poolSeed, uint256 kindSeed, uint256 valSeed, uint256 modeSeed) external {
        uint256 i = poolSeed % 2;
        ChangeKind kind = _changeKind(kindSeed);
        (bytes memory payload, bool validPayload) = _payload(kind, valSeed, modeSeed % 9 == 0);
        // Half of the invalid off-ramps are a registered pool instead of the zero address.
        if (kind == ChangeKind.SetOffRamp && !validPayload && valSeed % 2 == 1) {
            payload = abi.encode(address(pools[(valSeed / 2) % 2]));
        }
        _begin();
        uint256 flaw = (modeSeed / 9) % 16;
        (SignedApproval[] memory aps, bytes4 asel) = _msApprovals(
            i, Action.ProposeChange, keccak256(abi.encode(kind, keccak256(payload))), bytes32(0), flaw > 11 ? 0 : flaw
        );
        address actor = _actorFor(modeSeed / 5);
        bool cooling = _inCooldown(i, kind);
        bytes4[] memory al = actor != operatorAddr
            ? _a(PoolGovernance.NotOperator.selector)
            : _a(
                PoolGovernance.ZeroAddress.selector,
                PoolGovernance.InvalidParams.selector,
                PoolGovernance.RecoveryCooldown.selector,
                PoolGovernance.PayoutDestinationIsPool.selector,
                asel
            );
        (bool ok, bytes4 sel) =
            _call(actor, address(govs[i]), abi.encodeCall(PoolGovernance.proposeChange, (kind, payload, aps)));
        _settle("proposeChange", CAT_GOV, ok, sel, actor == operatorAddr && validPayload && asel == 0 && !cooling, al);
        _end(i, 0);
    }

    /// @notice Execute a pending change; time is moved to or just before its ready time. Also stale and unknown ids.
    function executeChange(uint256 poolSeed, uint256 chgSeed, uint256 modeSeed) external {
        uint256 i = poolSeed % 2;
        _begin();
        bytes32 id = _pickChange(i, chgSeed, modeSeed % 5 != 0);
        bool prepared;
        if (id == 0 && modeSeed % 4 != 0) {
            id = _prepareChange(i, chgSeed, chgSeed % 4 != 0);
            prepared = id != 0;
        }
        if (id == 0 || modeSeed % 13 == 0) id = keccak256(abi.encode("no-such-change", chgSeed));
        (,, uint256 executableAt) = govs[i].pendingChange(id);
        if (executableAt != 0) {
            if (modeSeed % 7 == 3 && executableAt - 1 > vm.getBlockTimestamp()) {
                vm.warp(executableAt - 1);
            } else if (prepared || modeSeed % 2 == 0) {
                _warpTo(executableAt + bound(chgSeed, 0, 1 days));
            }
        }
        uint256 idx = chIdx[_key(i, id)];
        bool ok = _runExecuteChange(i, id, _actorFor(modeSeed / 11));
        // A new off-ramp is followed by a disbursement, so money reaches it in many runs.
        if (ok && idx != 0 && chs[idx - 1].kind == ChangeKind.SetOffRamp) _prepareLoan(i, chgSeed, 2);
        _end(i, 0);
    }

    /// @dev Proposes a valid change so there is one to act on. Returns the id of a pending change, zero if none.
    ///      With `offRampOnly` it is a SetOffRamp to an off-ramp the pool does not use yet.
    function _prepareChange(uint256 i, uint256 seed, bool offRampOnly) internal returns (bytes32) {
        ChangeKind kind = offRampOnly ? ChangeKind.SetOffRamp : _changeKind(seed);
        // The payout destination is frozen after a recovery, so a parameter change stands in.
        if (_inCooldown(i, kind)) {
            kind = ChangeKind.SetParams;
            offRampOnly = false;
        }
        (bytes memory payload,) = _payload(kind, seed >> 8, false);
        if (offRampOnly) payload = abi.encode(offRampCands[1 + (seed >> 8) % 2]);
        (SignedApproval[] memory aps,) =
            _msApprovals(i, Action.ProposeChange, keccak256(abi.encode(kind, keccak256(payload))), bytes32(0), 0);
        (bool ok, bytes4 sel) =
            _call(operatorAddr, address(govs[i]), abi.encodeCall(PoolGovernance.proposeChange, (kind, payload, aps)));
        _settle("proposeChange", CAT_GOV, ok, sel, true, _none());
        _collect();
        return _pickChange(i, seed, true);
    }

    /// @dev Whether pending change `id` of pool `i` removes `signer`.
    function _removesSigner(uint256 i, bytes32 id, address signer) internal view returns (bool) {
        (ChangeKind kind, bytes memory payload,) = govs[i].pendingChange(id);
        return payload.length != 0 && kind == ChangeKind.RemoveSigner && abi.decode(payload, (address)) == signer;
    }

    /// @dev Whether `kind` moves the payout destination and a recovery of pool `i` executed less than 7 days ago.
    function _inCooldown(uint256 i, ChangeKind kind) internal view returns (bool) {
        if (kind != ChangeKind.SetOffRamp && kind != ChangeKind.SetWithdrawalAccount) return false;
        uint256 recovered = lastRecoveryAt[i];
        return recovered != 0 && vm.getBlockTimestamp() < recovered + Limits.RECOVERY_COOLDOWN;
    }

    function _runExecuteChange(uint256 i, bytes32 id, address actor) internal returns (bool ok) {
        (,, uint256 executableAt) = govs[i].pendingChange(id);
        uint256 idx = chIdx[_key(i, id)];
        bool paused = pools[i].paused();
        bool legit = actor == operatorAddr && executableAt != 0 && idx != 0 && chs[idx - 1].epoch == epoch[i]
            && vm.getBlockTimestamp() >= executableAt && !paused;
        bytes4[] memory al = actor != operatorAddr
            ? _a(PoolGovernance.NotOperator.selector)
            : _a(
                PoolGovernance.ChangeNotPending.selector,
                PoolGovernance.StaleChange.selector,
                PoolGovernance.TimelockNotElapsed.selector,
                PoolGovernance.PoolPaused.selector
            );
        bytes4 sel;
        (ok, sel) = _call(actor, address(govs[i]), abi.encodeCall(PoolGovernance.executeChange, (id)));
        _settle("executeChange", paused ? CAT_PAUSE : CAT_GOV, ok, sel, legit, al);
    }

    /// @notice Cancel a pending change with the approval of any signer, from any caller. Also broken approvals.
    function cancelChange(uint256 poolSeed, uint256 chgSeed, uint256 signerSeed, uint256 modeSeed) external {
        uint256 i = poolSeed % 2;
        _begin();
        bytes32 id = _pickChange(i, chgSeed, modeSeed % 5 != 0);
        if (id == 0 && modeSeed % 4 != 0) id = _prepareChange(i, chgSeed, false);
        if (id == 0 || modeSeed % 13 == 0) id = keccak256(abi.encode("no-such-change", chgSeed));
        (,, uint256 executableAt) = govs[i].pendingChange(id);
        uint256 flaw = (modeSeed / 13) % 12;
        (SignedApproval memory ap, bytes4 asel) =
            _anySignerApproval(i, Action.CancelChange, id, signerSeed % 3, flaw > 5 ? 0 : flaw);
        bytes4[] memory al =
            _a(PoolGovernance.ChangeNotPending.selector, PoolGovernance.CannotCancelOwnRemoval.selector, asel);
        (bool ok, bytes4 sel) =
            _call(actors[modeSeed % 5], address(govs[i]), abi.encodeCall(PoolGovernance.cancelChange, (id, ap)));
        _settle(
            "cancelChange", CAT_GOV, ok, sel, executableAt != 0 && asel == 0 && !_removesSigner(i, id, ap.signer), al
        );
        _end(i, 0);
    }

    /// @notice ADMIN proposes replacing every signer with the other signer set. Others must be refused.
    function proposeRecovery(uint256 poolSeed, uint256 modeSeed) external {
        uint256 i = poolSeed % 2;
        _begin();
        address actor = modeSeed % 5 == 4 ? _other(adminAddr, modeSeed) : adminAddr;
        (bytes32 pendingId,) = govs[i].pendingRecovery();
        uint8 target = 1 - activeSet[i];
        Signers memory s = _signersOf(target);
        bytes4[] memory al = _a(PoolGovernance.NotAdmin.selector, PoolGovernance.RecoveryAlreadyPending.selector);
        (bool ok, bytes4 sel) = _call(actor, address(govs[i]), abi.encodeCall(PoolGovernance.proposeRecovery, (s)));
        _settle("proposeRecovery", CAT_GOV, ok, sel, actor == adminAddr && pendingId == 0, al);
        _end(i, 0);
    }

    /// @notice Execute the pending recovery; time is moved to or just before its ready time.
    function executeRecovery(uint256 poolSeed, uint256 modeSeed) external {
        uint256 i = poolSeed % 2;
        _begin();
        (bytes32 pendingId, uint256 executableAt) = govs[i].pendingRecovery();
        if (pendingId == bytes32(0) && modeSeed % 3 == 0) {
            _prepareRecovery(i);
            (pendingId, executableAt) = govs[i].pendingRecovery();
        }
        if (pendingId != bytes32(0)) {
            if (modeSeed % 7 == 3 && executableAt - 1 > vm.getBlockTimestamp()) {
                vm.warp(executableAt - 1);
            } else if (modeSeed % 2 == 0) {
                _warpTo(executableAt + bound(modeSeed, 0, 1 days));
            }
        }
        address actor = _actorFor(modeSeed / 11);
        bool paused = pools[i].paused();
        bool legit =
            actor == operatorAddr && pendingId != bytes32(0) && vm.getBlockTimestamp() >= executableAt && !paused;
        bytes4[] memory al = actor != operatorAddr
            ? _a(PoolGovernance.NotOperator.selector)
            : _a(
                PoolGovernance.NoPendingRecovery.selector,
                PoolGovernance.TimelockNotElapsed.selector,
                PoolGovernance.PoolPaused.selector
            );
        (bool ok, bytes4 sel) = _call(actor, address(govs[i]), abi.encodeCall(PoolGovernance.executeRecovery, ()));
        _settle("executeRecovery", paused ? CAT_PAUSE : CAT_GOV, ok, sel, legit, al);
        _end(i, 0);
    }

    /// @dev ADMIN proposes the replacement of every signer by the other signer set.
    function _prepareRecovery(uint256 i) internal {
        (bytes32 pendingId,) = govs[i].pendingRecovery();
        if (pendingId != bytes32(0)) return;
        (bool ok, bytes4 sel) = _call(
            adminAddr, address(govs[i]), abi.encodeCall(PoolGovernance.proposeRecovery, (_signersOf(1 - activeSet[i])))
        );
        _settle("proposeRecovery", CAT_GOV, ok, sel, true, _none());
        _collect();
    }

    /// @notice Cancel the pending recovery with the approval of a current Manager or Supervisor (an Officer is
    ///         refused), from any caller.
    function cancelRecovery(uint256 poolSeed, uint256 signerSeed, uint256 modeSeed) external {
        uint256 i = poolSeed % 2;
        _begin();
        (bytes32 pendingId,) = govs[i].pendingRecovery();
        if (pendingId == bytes32(0) && modeSeed % 3 == 0) {
            _prepareRecovery(i);
            (pendingId,) = govs[i].pendingRecovery();
        }
        bytes32 subject = pendingId == bytes32(0) ? keccak256("no-recovery") : pendingId;
        uint256 flaw = (modeSeed / 5) % 12;
        (SignedApproval memory ap, bytes4 asel) =
            _anySignerApproval(i, Action.CancelRecovery, subject, signerSeed % 3, flaw > 5 ? 0 : flaw);
        bytes4[] memory al =
            _a(PoolGovernance.NoPendingRecovery.selector, PoolGovernance.WrongSignerRole.selector, asel);
        (bool ok, bytes4 sel) =
            _call(actors[modeSeed % 5], address(govs[i]), abi.encodeCall(PoolGovernance.cancelRecovery, (ap)));
        // Officers (role index 0) cannot cancel a recovery; Managers and Supervisors can.
        bool eligible = signerSeed % 3 != 0;
        _settle("cancelRecovery", CAT_GOV, ok, sel, pendingId != bytes32(0) && asel == 0 && eligible, al);
        _end(i, 0);
    }

    // =============================================================================================
    // Actions: pause and time
    // =============================================================================================

    /// @notice Pause one pool; only the PAUSER may.
    function pause(uint256 poolSeed, uint256 actorSeed) external {
        uint256 i = poolSeed % 2;
        _begin();
        address actor = actorSeed % 6 == 0 ? pauserAddr : _other(pauserAddr, actorSeed);
        (bool ok, bytes4 sel) = _call(actor, address(pools[i]), abi.encodeCall(KoperasiPool.pause, ()));
        _settle("pause", CAT_AUTH, ok, sel, actor == pauserAddr, _a(KoperasiPool.NotPauser.selector));
        _end(i, 0);
    }

    /// @notice Clear one pool's pause flag; only the ADMIN may.
    function unpause(uint256 poolSeed, uint256 actorSeed) external {
        uint256 i = poolSeed % 2;
        _begin();
        address actor = actorSeed % 4 == 0 ? _other(adminAddr, actorSeed) : adminAddr;
        (bool ok, bytes4 sel) = _call(actor, address(pools[i]), abi.encodeCall(KoperasiPool.unpause, ()));
        _settle("unpause", CAT_AUTH, ok, sel, actor == adminAddr, _a(KoperasiPool.NotAdmin.selector));
        _end(i, 0);
    }

    /// @notice Pause every pool; only the PAUSER may.
    function pauseAll(uint256 actorSeed) external {
        _begin();
        address actor = actorSeed % 6 == 0 ? pauserAddr : _other(pauserAddr, actorSeed);
        (bool ok, bytes4 sel) = _call(actor, address(factory), abi.encodeCall(KoperasiPoolFactory.pauseAll, ()));
        _settle(
            "pauseAll",
            CAT_AUTH,
            ok,
            sel,
            actor == pauserAddr,
            _a(IAccessControl.AccessControlUnauthorizedAccount.selector)
        );
        _end(0, 0);
    }

    /// @notice Lift the global pause; only the ADMIN may.
    function unpauseAll(uint256 actorSeed) external {
        _begin();
        address actor = actorSeed % 4 == 0 ? _other(adminAddr, actorSeed) : adminAddr;
        (bool ok, bytes4 sel) = _call(actor, address(factory), abi.encodeCall(KoperasiPoolFactory.unpauseAll, ()));
        _settle(
            "unpauseAll",
            CAT_AUTH,
            ok,
            sel,
            actor == adminAddr,
            _a(IAccessControl.AccessControlUnauthorizedAccount.selector)
        );
        _end(0, 0);
    }

    /// @notice Move time forward by up to 30 days.
    function warp(uint256 dt) external {
        vm.warp(vm.getBlockTimestamp() + bound(dt, 1, 30 days));
    }

    // =============================================================================================
    // Actions: attacks on the token and the factory
    // =============================================================================================

    /// @notice One attack on the token or the pool's token entry points. Every variant must revert.
    function attackToken(uint256 kindSeed, uint256 actorSeed, uint256 poolSeed, uint256 seed) external {
        uint256 i = poolSeed % 2;
        uint256 kind = kindSeed % 13;
        bytes32 ref = _freshRef("attack");
        if (kind <= 4) _attackMint(i, kind, actorSeed, seed, ref);
        else if (kind <= 8) _attackEntry(i, kind, actorSeed, seed, ref);
        else _attackRepay(i, kind, seed, ref);
    }

    /// @dev Kinds 0 to 4: mint and burn misuse.
    function _attackMint(uint256 i, uint256 kind, uint256 actorSeed, uint256 seed, bytes32 ref) internal {
        address pool = address(pools[i]);
        uint256 amount = bound(seed, 1, 1_000_000);
        address caller = bridgeAddr;
        bytes memory data;
        bytes4 expected;
        uint8 cat = CAT_AUTH;
        if (kind == 0) {
            caller = _nonBridge(actorSeed);
            data = abi.encodeCall(MockIDRX.mintToPool, (pool, amount, MintKind.Deposit, ref, bytes32(0)));
            expected = MockIDRX.NotBridge.selector;
        } else if (kind == 1) {
            address[4] memory targets = [stranger, address(token), address(factory), address(govs[i])];
            data = abi.encodeCall(MockIDRX.mintToPool, (targets[seed % 4], amount, MintKind.Deposit, ref, bytes32(0)));
            expected = MockIDRX.NotAPool.selector;
        } else if (kind == 2) {
            if (usedRefs.length == 0) return _skip();
            bytes32 used = usedRefs[seed % usedRefs.length];
            data = abi.encodeCall(MockIDRX.mintToPool, (pool, amount, MintKind.Deposit, used, bytes32(0)));
            expected = MockIDRX.RefAlreadyUsed.selector;
            cat = CAT_REUSE;
        } else if (kind == 3) {
            address[7] memory holders =
                [pool, address(pools[1 - i]), stranger, operatorAddr, adminAddr, address(0), officer];
            data = abi.encodeCall(MockIDRX.burnFrom, (pool, holders[seed % 7], amount, ref));
            expected = MockIDRX.InvalidBurnHolder.selector;
        } else {
            caller = _nonBridge(actorSeed);
            data = abi.encodeCall(MockIDRX.burnFrom, (pool, govs[i].offRamp(), amount, ref));
            expected = MockIDRX.NotBridge.selector;
        }
        _begin();
        (bool ok, bytes4 sel) = _call(caller, address(token), data);
        _settle("attackToken", cat, ok, sel, false, _a(expected));
        _end(i, 0);
    }

    /// @dev Kinds 5 to 8: direct `onMint`, transfers into the pool, a deposit that names a loan.
    function _attackEntry(uint256 i, uint256 kind, uint256 actorSeed, uint256 seed, bytes32 ref) internal {
        address pool = address(pools[i]);
        uint256 amount = bound(seed, 1, 1_000_000);
        address caller = actors[actorSeed % 5];
        address target = address(token);
        bytes memory data;
        bytes4 expected = MockIDRX.TransferToPoolNotAllowed.selector;
        if (kind == 5) {
            target = pool;
            data = abi.encodeCall(KoperasiPool.onMint, (amount, MintKind(seed % 2), ref, bytes32(0)));
            expected = KoperasiPool.NotToken.selector;
        } else if (kind == 6) {
            if (seed % 2 != 0) caller = govs[i].offRamp();
            data = abi.encodeCall(token.transfer, (pool, amount));
        } else if (kind == 7) {
            vm.prank(caller);
            token.approve(address(this), amount);
            data = abi.encodeCall(token.transferFrom, (caller, pool, amount));
            caller = address(this);
        } else {
            caller = bridgeAddr;
            data = abi.encodeCall(MockIDRX.mintToPool, (pool, amount, MintKind.Deposit, ref, keccak256("loan")));
            expected = KoperasiPool.DepositHasLoanId.selector;
        }
        _begin();
        (bool ok, bytes4 sel) = _call(caller, target, data);
        _settle("attackToken", CAT_AUTH, ok, sel, false, _a(expected));
        _end(i, 0);
    }

    /// @dev Repayment attacks (kinds 9 to 12): unknown loan, zero amount, a loan of the other pool, a closed loan.
    function _attackRepay(uint256 i, uint256 kind, uint256 seed, bytes32 ref) internal {
        bytes32 loanId;
        uint256 amount = bound(seed, 1, 1_000_000);
        bytes4 expected = KoperasiPool.UnknownLoan.selector;
        if (kind == 9) {
            loanId = seed % 2 == 0 ? bytes32(0) : keccak256(abi.encode("unknown-loan", seed));
        } else if (kind == 10) {
            loanId = _pick(i, seed, MASK_LIVE);
            if (loanId == 0) return _skip();
            amount = 0;
            expected = KoperasiPool.ZeroAmount.selector;
        } else if (kind == 11) {
            loanId = _pickAny(1 - i, seed);
            if (loanId == 0) return _skip();
        } else {
            uint256 closed = (1 << uint8(LoanStatus.Rejected)) | (1 << uint8(LoanStatus.Cancelled))
                | (1 << uint8(LoanStatus.Repaid)) | MASK_APPROVED | MASK_SUBMITTED | MASK_REVIEW;
            loanId = _pick(i, seed, closed);
            if (loanId == 0) return _skip();
            expected = KoperasiPool.InvalidStatus.selector;
        }
        _begin();
        (bool ok, bytes4 sel) = _call(
            bridgeAddr,
            address(token),
            abi.encodeCall(MockIDRX.mintToPool, (address(pools[i]), amount, MintKind.Repayment, ref, loanId))
        );
        _settle("attackRepay", CAT_STATE, ok, sel, false, _a(expected));
        _end(i, 0);
    }

    /// @notice One attack on the factory, governance or a clone's initializer. Every variant must revert.
    function attackFactory(uint256 kindSeed, uint256 actorSeed, uint256 poolSeed) external {
        uint256 i = poolSeed % 2;
        uint256 kind = kindSeed % 8;
        address actor = actors[actorSeed % 5];
        // Kinds 0 and 1 need DEFAULT_ADMIN_ROLE, which none of the five actors holds (the operational ADMIN included).
        if (kind == 2 || kind == 7) actor = _other(adminAddr, actorSeed);
        _begin();
        bool ok;
        bytes4 sel;
        bytes4[] memory al = _a(IAccessControl.AccessControlUnauthorizedAccount.selector);

        if (kind == 0) {
            bytes32[5] memory rolesList = [Roles.BRIDGE, Roles.ADMIN, Roles.OPERATOR, Roles.PAUSER, bytes32(0)];
            (ok, sel) = _call(
                actor, address(factory), abi.encodeCall(IAccessControl.grantRole, (rolesList[actorSeed / 5 % 5], actor))
            );
        } else if (kind == 1) {
            (ok, sel) = _call(actor, address(factory), abi.encodeCall(KoperasiPoolFactory.setScorer, (actor)));
        } else if (kind == 2) {
            (ok, sel) = _call(
                actor,
                address(factory),
                abi.encodeCall(
                    KoperasiPoolFactory.createPool,
                    (keccak256("evil"), _signersOf(0), defaultParams(), actor, actor, bytes32(0))
                )
            );
        } else if (kind == 3) {
            (ok, sel) = _call(
                actor,
                address(pools[i]),
                abi.encodeWithSelector(
                    bytes4(keccak256("initialize(address,address,address,bytes32,address)")),
                    address(factory),
                    address(govs[i]),
                    address(token),
                    bytes32(uint256(1)),
                    actor
                )
            );
            al = _a(Initializable.InvalidInitialization.selector);
        } else if (kind == 4) {
            (ok, sel) = _call(
                actor,
                address(govs[i]),
                abi.encodeCall(
                    PoolGovernance.initialize,
                    (actor, IRoleRegistry(address(factory)), _signersOf(0), defaultParams(), actor, bytes32(0))
                )
            );
            al = _a(Initializable.InvalidInitialization.selector);
        } else if (kind == 5) {
            (ok, sel) = _call(
                actor, address(factory), abi.encodeCall(KoperasiPoolFactory.consumeLoanId, (keccak256("evil-loan")))
            );
            al = _a(KoperasiPoolFactory.NotPool.selector);
        } else if (kind == 6) {
            (ok, sel) = _call(
                actor,
                address(govs[i]),
                abi.encodeCall(
                    PoolGovernance.verifyApprovals,
                    (Action.Approve, bytes32(0), bytes32(0), new SignedApproval[](0), new SignerRole[](0))
                )
            );
            al = _a(PoolGovernance.NotPool.selector);
        } else {
            (ok, sel) =
                _call(actor, address(token), abi.encodeCall(MockIDRX.setRegistry, (IPoolRegistry(address(factory)))));
            al = _a(MockIDRX.NotDeployer.selector);
        }
        _settle("attackFactory", CAT_AUTH, ok, sel, false, al);
        _end(i, 0);
    }

    // =============================================================================================
    // Loan flow steps
    // =============================================================================================

    function _terms(uint256 i, uint256 g, uint256 r, uint256 p, uint256 w)
        internal
        view
        returns (Terms memory t, bool feasible)
    {
        PoolParams memory params = govs[i].getParams();
        t.grade = Grade(bound(g, 0, 2));
        t.rec = bound(r, Limits.MIN_PRINCIPAL, Limits.MAX_PRINCIPAL);
        t.termMonths = uint8(bound(w, Limits.MIN_MONTHS, Limits.MAX_MONTHS));
        uint256 cap = t.rec * params.maxOverrideBps / Limits.BPS;
        uint256 poolCap = pools[i].poolValue() * params.maxLoanBps / Limits.BPS;
        if (poolCap < cap) cap = poolCap;
        if (cap > Limits.MAX_PRINCIPAL) cap = Limits.MAX_PRINCIPAL;
        if (cap < Limits.MIN_PRINCIPAL) return (t, false);
        t.principal = bound(p, Limits.MIN_PRINCIPAL, cap);
        feasible = true;
    }

    function _submit(uint256 i, bytes32 id) internal returns (bool ok) {
        bool paused = pools[i].paused();
        bytes4 sel;
        (ok, sel) = _call(
            operatorAddr,
            address(pools[i]),
            abi.encodeCall(
                KoperasiPool.submit, (id, keccak256(abi.encode("app", id)), keccak256(abi.encode("consent", id)))
            )
        );
        _settle("submit", paused ? CAT_PAUSE : CAT_STATE, ok, sel, !paused, _a(KoperasiPool.Paused.selector));
        if (ok) {
            LoanGhost storage g = lg[id];
            g.pool = uint8(i);
            g.tracked = true;
            g.last = LoanStatus.Submitted;
            allLoans.push(id);
            loansOf[i].push(id);
            seenTransition[uint8(LoanStatus.None)][uint8(LoanStatus.Submitted)] = true;
        }
    }

    function _review(uint256 i, bytes32 id) internal returns (bool ok) {
        bool paused = pools[i].paused();
        (SignedApproval memory ap,) = _officerApproval(i, Action.StartReview, id, bytes32(0), 0);
        bytes4 sel;
        (ok, sel) = _call(operatorAddr, address(pools[i]), abi.encodeCall(KoperasiPool.startReview, (id, ap)));
        _settle("startReview", paused ? CAT_PAUSE : CAT_STATE, ok, sel, !paused, _a(KoperasiPool.Paused.selector));
        _obs(id);
    }

    function _confirm(uint256 i, bytes32 id) internal {
        (bool ok, bytes4 sel) = _call(
            operatorAddr,
            address(pools[i]),
            abi.encodeCall(KoperasiPool.confirmTerms, (id, keccak256(abi.encode("terms", id))))
        );
        _settle("confirmTerms", CAT_STATE, ok, sel, true, _none());
        _obs(id);
    }

    function _cancelApproved(uint256 i, bytes32 id, uint256 flaw, address actor) internal {
        (SignedApproval memory ap, bytes4 asel) = _officerApproval(i, Action.Cancel, id, bytes32(0), flaw);
        _officerOp(
            "cancelLoan",
            i,
            actor,
            abi.encodeCall(KoperasiPool.cancel, (id, ap)),
            pools[i].getLoan(id).status == LoanStatus.Approved,
            asel,
            _a(KoperasiPool.InvalidStatus.selector)
        );
        _obs(id);
    }

    /// @dev Approve with `flaw` (0 = none). Returns whether the call succeeded.
    function _approve(uint256 i, bytes32 id, Terms memory t, uint256 flaw) internal returns (bool ok) {
        if (!_shapeTerms(i, t, flaw)) return false;
        if (flaw == 8 && lastScoreNonce == 0) return false;

        ApproveCall memory c;
        c.input = ApproveInput({
            principal: t.principal,
            termMonths: t.termMonths,
            decisionCommitment: flaw == 16 ? bytes32(0) : keccak256(abi.encode("decision", id))
        });
        (c.score, c.ids) = _buildScore(id, t, flaw);
        c.scoreSig = signScore(flaw == 7 ? strangerPk : scorerPk, address(factory), c.score);
        bytes4 sel;
        bool applicable;
        (c.approvals, sel, applicable) = _buildApprovals(i, id, c, flaw);
        if (!applicable) return false;
        if (flaw != 0 && sel == 0) sel = _flawSel(flaw);

        uint256 poolValueBefore = pools[i].poolValue();
        bool paused = pools[i].paused();
        bytes4 rsel;
        (ok, rsel) = _call(
            operatorAddr,
            address(pools[i]),
            abi.encodeCall(KoperasiPool.approve, (id, c.input, c.score, c.scoreSig, c.ids, c.approvals))
        );
        bool legit = flaw == 0 && !paused;
        _settle(
            "approve",
            paused ? CAT_PAUSE : CAT_APPROVE,
            ok,
            rsel,
            legit,
            paused ? _a(KoperasiPool.Paused.selector) : _a(sel)
        );
        if (ok && legit) {
            LoanGhost storage g = lg[id];
            g.legitApproved = true;
            g.scoreSigned = true;
            g.officerApproved = true;
            g.managerRequired = t.principal > govs[i].getParams().singleApprovalLimit;
            g.managerApproved = c.approvals.length == 2;
            g.grade = t.grade;
            g.principal = t.principal;
            g.poolValueAtApprove = poolValueBefore;
            g.maxLoanBps = govs[i].getParams().maxLoanBps;
        }
        _obs(id);
    }

    /// @dev Bends `t` for the flaws that change the terms. False when the flaw does not apply.
    function _shapeTerms(uint256 i, Terms memory t, uint256 flaw) internal view returns (bool) {
        PoolParams memory p = govs[i].getParams();
        if (flaw == 12) {
            uint256 limit = pools[i].poolValue() * p.maxLoanBps / Limits.BPS + 1;
            t.rec = Limits.MAX_PRINCIPAL;
            t.principal = limit < Limits.MIN_PRINCIPAL ? Limits.MIN_PRINCIPAL : limit;
            return t.principal <= Limits.MAX_PRINCIPAL;
        }
        if (flaw == 13) {
            t.principal = t.rec * p.maxOverrideBps / Limits.BPS + 1;
            return t.principal <= Limits.MAX_PRINCIPAL;
        }
        if (flaw == 17) t.termMonths = Limits.MAX_MONTHS + 1;
        if (flaw == 18) t.principal = Limits.MIN_PRINCIPAL - 1;
        if (flaw == 19) t.principal = Limits.MAX_PRINCIPAL + 1;
        return true;
    }

    function _buildScore(bytes32 id, Terms memory t, uint256 flaw)
        internal
        returns (Score memory s, bytes32[] memory ids)
    {
        ids = new bytes32[](1);
        ids[0] = flaw == 14
            ? keccak256(abi.encode("unknown-attestation", id))
            : recordAttestation(id, keccak256(abi.encode("nullifier", id)));
        s = Score({
            applicationRef: flaw == 15 ? keccak256(abi.encode("other-application", id)) : id,
            grade: flaw == 6 ? Grade.D : t.grade,
            recommendedLimit: t.rec,
            recommendedMonths: t.termMonths,
            featureCommitment: keccak256("features"),
            attestationsHash: keccak256(abi.encodePacked(ids)),
            rulesVersion: keccak256("rules-v1"),
            nonce: flaw == 8 ? lastScoreNonce : freshNonce(),
            deadline: flaw == 9 ? vm.getBlockTimestamp() - 1 : vm.getBlockTimestamp() + 1 hours
        });
    }

    function _buildApprovals(uint256 i, bytes32 id, ApproveCall memory c, uint256 flaw)
        internal
        returns (SignedApproval[] memory aps, bytes4 sel, bool applicable)
    {
        applicable = true;
        bool needsMgr = c.input.principal > govs[i].getParams().singleApprovalLimit;
        if (flaw == 1) return (new SignedApproval[](0), PoolGovernance.NoApprovals.selector, true);
        if ((flaw == 3 || flaw == 20) && !needsMgr) return (aps, sel, false);

        bytes32 ph = keccak256(
            abi.encode(
                flaw == 5 ? c.input.principal + 1 : c.input.principal,
                c.input.termMonths,
                c.input.decisionCommitment,
                factory.scoreDigest(c.score)
            )
        );
        uint8 act = activeSet[i];
        uint256 officerKey = setPk[act][0];
        uint256 nonce = freshNonce();
        if (flaw == 2) {
            officerKey = strangerPk;
            sel = PoolGovernance.SignerNotRegistered.selector;
        } else if (flaw == 22) {
            officerKey = setPk[1 - act][0];
            sel = PoolGovernance.SignerNotRegistered.selector;
        } else if (flaw == 4) {
            officerKey = setPk[act][1];
            sel = PoolGovernance.WrongSignerRole.selector;
        } else if (flaw == 11) {
            nonce = lastUsedNonce[address(govs[i])][setAddr[act][0]];
            if (nonce == 0) return (aps, sel, false);
            sel = PoolGovernance.NonceAlreadyUsed.selector;
        }
        aps = new SignedApproval[](flaw == 3 ? 1 : (needsMgr ? 2 : 1));
        aps[0] = signApproval(officerKey, address(govs[i]), address(pools[i]), Action.Approve, id, ph, nonce);
        if (aps.length == 2) {
            aps[1] = _signAs(i, flaw == 20 ? setPk[act][2] : setPk[act][1], Action.Approve, id, ph);
            if (flaw == 20) sel = PoolGovernance.WrongSignerRole.selector;
        }
    }

    function _flawSel(uint256 flaw) internal pure returns (bytes4) {
        if (flaw == 5) return PoolGovernance.InvalidSignature.selector;
        if (flaw == 6) return KoperasiPool.GradeDeclined.selector;
        if (flaw == 7) return KoperasiPoolFactory.InvalidScoreSignature.selector;
        if (flaw == 8) return KoperasiPoolFactory.ScoreNonceUsed.selector;
        if (flaw == 9) return KoperasiPoolFactory.ScoreExpired.selector;
        if (flaw == 12) return KoperasiPool.ExceedsPoolLimit.selector;
        if (flaw == 13) return KoperasiPool.ExceedsOverrideLimit.selector;
        if (flaw == 14) return KoperasiPool.AttestationInvalid.selector;
        if (flaw == 15) return KoperasiPool.ScoreApplicationMismatch.selector;
        if (flaw == 16) return KoperasiPool.ZeroCommitment.selector;
        if (flaw == 17) return KoperasiPool.InvalidTermMonths.selector;
        if (flaw == 18 || flaw == 19) return KoperasiPool.PrincipalOutOfRange.selector;
        if (flaw == 3) return PoolGovernance.ApprovalCountMismatch.selector;
        return KoperasiPool.InvalidStatus.selector; // flaw 21: approve a loan that is not under review
    }

    // =============================================================================================
    // Approvals
    // =============================================================================================

    function _signAs(uint256 i, uint256 pk, Action a, bytes32 subject, bytes32 ph)
        internal
        returns (SignedApproval memory)
    {
        return signApproval(pk, address(govs[i]), address(pools[i]), a, subject, ph, freshNonce());
    }

    /// @dev An Officer approval (the role is checked, so a wrong-role flaw applies).
    function _officerApproval(uint256 i, Action a, bytes32 subject, bytes32 ph, uint256 flaw)
        internal
        returns (SignedApproval memory, bytes4)
    {
        return _singleApproval(i, a, subject, ph, 0, true, flaw);
    }

    /// @dev An approval of any signer of the active set (the cancel actions).
    function _anySignerApproval(uint256 i, Action a, bytes32 subject, uint256 roleIdx, uint256 flaw)
        internal
        returns (SignedApproval memory, bytes4)
    {
        return _singleApproval(i, a, subject, bytes32(0), roleIdx, false, flaw);
    }

    /// @dev One approval of the active signer set at `roleIdx` (0 officer, 1 manager, 2 supervisor), with `flaw`:
    ///      1 stranger, 2 signer of the inactive set, 3 wrong subject, 4 other pool's domain, 5 reused nonce,
    ///      6 wrong role (only when `roleBound`). Returns the selector the flaw must fail with, zero when valid.
    function _singleApproval(
        uint256 i,
        Action a,
        bytes32 subject,
        bytes32 ph,
        uint256 roleIdx,
        bool roleBound,
        uint256 flaw
    ) internal returns (SignedApproval memory ap, bytes4 sel) {
        Signing memory g = Signing({
            gov: address(govs[i]), pool: address(pools[i]), pk: setPk[activeSet[i]][roleIdx], nonce: freshNonce()
        });
        address signerAddr = setAddr[activeSet[i]][roleIdx];
        if (flaw == 1) {
            g.pk = strangerPk;
            sel = PoolGovernance.SignerNotRegistered.selector;
        } else if (flaw == 2) {
            g.pk = setPk[1 - activeSet[i]][roleIdx];
            sel = PoolGovernance.SignerNotRegistered.selector;
        } else if (flaw == 3) {
            subject = bytes32(uint256(subject) ^ 1);
            sel = PoolGovernance.InvalidSignature.selector;
        } else if (flaw == 4) {
            g.gov = address(govs[1 - i]);
            g.pool = address(pools[1 - i]);
            sel = PoolGovernance.InvalidSignature.selector;
        } else if (flaw == 5 && lastUsedNonce[g.gov][signerAddr] != 0) {
            g.nonce = lastUsedNonce[g.gov][signerAddr];
            sel = PoolGovernance.NonceAlreadyUsed.selector;
        } else if (flaw == 6 && roleBound) {
            g.pk = setPk[activeSet[i]][(roleIdx + 1) % 3];
            sel = PoolGovernance.WrongSignerRole.selector;
        }
        ap = signApproval(g.pk, g.gov, g.pool, a, subject, ph, g.nonce);
    }

    /// @dev Manager and Supervisor approvals of the active set, with `flaw`: 1 stranger as manager, 2 officer as
    ///      manager, 3 manager only, 4 none, 5 manager twice, 6 reused nonce, 7 wrong subject, 8 manager of the
    ///      inactive set, 9 swapped order, 10 wrong action, 11 other pool's domain.
    function _msApprovals(uint256 i, Action a, bytes32 subject, bytes32 ph, uint256 flaw)
        internal
        returns (SignedApproval[] memory aps, bytes4 sel)
    {
        Signing memory g = Signing({
            gov: address(govs[i]), pool: address(pools[i]), pk: setPk[activeSet[i]][1], nonce: freshNonce()
        });
        uint256 spk = setPk[activeSet[i]][2];
        uint256 nonceS = freshNonce();
        if (flaw == 6 && lastUsedNonce[g.gov][setAddr[activeSet[i]][1]] == 0) flaw = 0;

        aps = new SignedApproval[](flaw == 3 ? 1 : (flaw == 4 ? 0 : 2));
        if (flaw == 4) return (aps, PoolGovernance.NoApprovals.selector);
        if (flaw == 1) {
            g.pk = strangerPk;
            sel = PoolGovernance.SignerNotRegistered.selector;
        } else if (flaw == 2) {
            g.pk = setPk[activeSet[i]][0];
            sel = PoolGovernance.WrongSignerRole.selector;
        } else if (flaw == 3) {
            sel = PoolGovernance.ApprovalCountMismatch.selector;
        } else if (flaw == 5) {
            spk = g.pk;
            sel = PoolGovernance.WrongSignerRole.selector;
        } else if (flaw == 6) {
            g.nonce = lastUsedNonce[g.gov][setAddr[activeSet[i]][1]];
            sel = PoolGovernance.NonceAlreadyUsed.selector;
        } else if (flaw == 7) {
            subject = bytes32(uint256(subject) ^ 1);
            sel = PoolGovernance.InvalidSignature.selector;
        } else if (flaw == 8) {
            g.pk = setPk[1 - activeSet[i]][1];
            sel = PoolGovernance.SignerNotRegistered.selector;
        } else if (flaw == 9) {
            (g.pk, spk) = (spk, g.pk);
            sel = PoolGovernance.WrongSignerRole.selector;
        } else if (flaw == 10) {
            a = a == Action.Withdraw ? Action.ProposeChange : Action.Withdraw;
            sel = PoolGovernance.InvalidSignature.selector;
        } else if (flaw == 11) {
            g.gov = address(govs[1 - i]);
            g.pool = address(pools[1 - i]);
            sel = PoolGovernance.InvalidSignature.selector;
        }
        aps[0] = signApproval(g.pk, g.gov, g.pool, a, subject, ph, g.nonce);
        if (aps.length == 2) aps[1] = signApproval(spk, g.gov, g.pool, a, subject, ph, nonceS);
    }

    // =============================================================================================
    // Governance payloads
    // =============================================================================================

    function _changeKind(uint256 seed) internal pure returns (ChangeKind) {
        uint256 k = seed % 4;
        if (k <= 1) return ChangeKind.SetOffRamp;
        if (k == 2) return ChangeKind.SetWithdrawalAccount;
        return ChangeKind.SetParams;
    }

    function _payload(ChangeKind kind, uint256 seed, bool invalid) internal view returns (bytes memory, bool) {
        if (kind == ChangeKind.SetOffRamp) {
            return (abi.encode(invalid ? address(0) : offRampCands[seed % 3]), !invalid);
        }
        if (kind == ChangeKind.SetWithdrawalAccount) {
            return (abi.encode(keccak256(abi.encode("account", seed))), true);
        }
        uint256 h = uint256(keccak256(abi.encode("params", seed)));
        PoolParams memory p;
        // The casts take a few bits of a hash that were reduced below the target type's range first.
        p.aprBps = [
            uint16(invalid ? Limits.MAX_APR_BPS + 1 : Limits.MIN_APR_BPS + h % 451),
            uint16(Limits.MIN_APR_BPS + (h >> 16) % 451),
            uint16(Limits.MIN_APR_BPS + (h >> 32) % 451)
        ];
        p.maxLoanBps = uint16(1000 + (h >> 48) % 9001);
        p.singleApprovalLimit = 1 + (h >> 64) % 3_000_000_000;
        p.maxOverrideBps = uint16(10_000 + (h >> 96) % 10_001);
        p.withdrawDelay = uint32(5 minutes + (h >> 112) % 3 days);
        p.serviceFeeBps = uint16((h >> 144) % 2001);
        return (abi.encode(p), !invalid);
    }

    function _signersOf(uint8 set) internal view returns (Signers memory s) {
        s.officers = new address[](1);
        s.officers[0] = setAddr[set][0];
        s.managers = new address[](1);
        s.managers[0] = setAddr[set][1];
        s.supervisors = new address[](1);
        s.supervisors[0] = setAddr[set][2];
    }

    // =============================================================================================
    // Selection, actors, time
    // =============================================================================================

    /// @dev A loan in one of `mask`'s statuses; when there is none, three times out of four one is created
    ///      (target 1: approved and confirmed, 2: live, 3: defaulted), so deep states are reached in few calls.
    function _pickOrPrepare(uint256 i, uint256 seed, uint256 mask, uint256 target, uint256 chance)
        internal
        returns (bytes32 id)
    {
        id = _pick(i, seed, mask);
        if (id == 0 && chance % 4 != 0) id = _prepareLoan(i, seed, target);
    }

    function _prepareLoan(uint256 i, uint256 seed, uint256 target) internal returns (bytes32 id) {
        uint256 h = uint256(keccak256(abi.encode("prepare", seed)));
        (Terms memory t, bool feasible) = _terms(i, h, h >> 32, h >> 64, h >> 96);
        if (!feasible) return 0;
        id = _freshLoanId();
        if (!(_submit(i, id) && _review(i, id) && _approve(i, id, t, 0))) return 0;
        _confirm(i, id);
        if (target == 1) return id;
        if (!_runDisburse(i, id, operatorAddr)) return 0;
        if (target == 2) return id;
        _warpPastDefault(i, id, h >> 128);
        if (!_runMarkDefault(i, id, operatorAddr, 0)) return 0;
    }

    function _pick(uint256 i, uint256 seed, uint256 mask) internal view returns (bytes32) {
        bytes32[] storage list = loansOf[i];
        uint256 n = list.length;
        for (uint256 k; k < n; ++k) {
            bytes32 cand = list[(seed % n + k) % n];
            if (mask & (1 << uint8(lg[cand].last)) != 0) return cand;
        }
        return bytes32(0);
    }

    function _pickAny(uint256 i, uint256 seed) internal view returns (bytes32) {
        uint256 n = loansOf[i].length;
        return n == 0 ? bytes32(0) : loansOf[i][seed % n];
    }

    function _pickWithdrawal(uint256 i, uint256 seed, bool pendingOnly) internal view returns (bytes32) {
        uint256 n = wds.length;
        for (uint256 k; k < n; ++k) {
            WithdrawalGhost storage w = wds[(seed % n + k) % n];
            if (w.pool != i || (pendingOnly && (w.executed || w.cancelled))) continue;
            return w.id;
        }
        return bytes32(0);
    }

    /// @dev A pending withdrawal bound to the withdrawal account and off-ramp governance has today.
    function _pickFresh(uint256 i, uint256 seed) internal view returns (bytes32) {
        uint256 n = wds.length;
        for (uint256 k; k < n; ++k) {
            WithdrawalGhost storage w = wds[(seed % n + k) % n];
            if (w.pool != i || w.executed || w.cancelled) continue;
            (, bytes32 accountRef,,) = pools[i].getWithdrawal(w.id);
            if (accountRef == govs[i].withdrawalAccountRef() && w.offRamp == govs[i].offRamp()) return w.id;
        }
        return bytes32(0);
    }

    function _pickChange(uint256 i, uint256 seed, bool pendingOnly) internal view returns (bytes32) {
        uint256 n = chs.length;
        for (uint256 k; k < n; ++k) {
            ChangeGhost storage c = chs[(seed % n + k) % n];
            if (c.pool != i || (pendingOnly && (c.executed || c.cancelled))) continue;
            return c.id;
        }
        return bytes32(0);
    }

    function _key(uint256 i, bytes32 id) internal pure returns (bytes32) {
        return keccak256(abi.encode(i, id));
    }

    /// @dev Flaw index for single approvals: one in two times none, otherwise 1 to 6.
    function _flawOf(uint256 seed) internal pure returns (uint256) {
        uint256 f = seed % 12;
        return f > 6 ? 0 : f;
    }

    /// @dev Allowed revert selectors: NotOperator for a wrong caller; the approval flaw when the call would
    ///      otherwise be eligible; the state errors `ineligible` otherwise.
    function _allowedFor(address actor, bool eligible, bytes4 asel, bytes4[] memory ineligible)
        internal
        view
        returns (bytes4[] memory)
    {
        if (actor != operatorAddr) return _a(KoperasiPool.NotOperator.selector);
        return eligible ? _a(asel) : ineligible;
    }

    function _actorFor(uint256 seed) internal view returns (address) {
        return seed % 8 == 7 ? _nonOperator(seed / 8) : operatorAddr;
    }

    function _nonOperator(uint256 seed) internal view returns (address) {
        return actors[1 + seed % 4];
    }

    function _nonBridge(uint256 seed) internal view returns (address) {
        return _other(bridgeAddr, seed);
    }

    function _other(address exclude, uint256 seed) internal view returns (address) {
        for (uint256 k; k < 5; ++k) {
            address a = actors[(seed % 5 + k) % 5];
            if (a != exclude) return a;
        }
        return stranger;
    }

    function _warpTo(uint256 ts) internal {
        if (ts > vm.getBlockTimestamp()) vm.warp(ts);
    }

    function _dueTs(Loan memory loan) internal pure returns (uint256) {
        if (loan.scheduleDue == 0 || loan.scheduleMonths == 0) return 0;
        uint256 k = (loan.paidSinceSchedule * loan.scheduleMonths) / loan.scheduleDue + 1;
        if (k > loan.scheduleMonths) return 0;
        return loan.scheduleStart + k * Limits.DAYS_PER_MONTH * 1 days;
    }

    /// @dev Moves time so the loan is 1 to 61 days past due, when it is not late yet.
    function _warpIntoWindow(uint256 i, bytes32 id, uint256 seed) internal {
        if (pools[i].daysPastDue(id) != 0) return;
        uint256 due = _dueTs(pools[i].getLoan(id));
        if (due != 0) _warpTo(due + 1 days + bound(seed, 0, 60 days));
    }

    /// @dev Moves time so the loan is more than 90 days past due, when it is not yet.
    function _warpPastDefault(uint256 i, bytes32 id, uint256 seed) internal {
        if (pools[i].daysPastDue(id) > Limits.DEFAULT_AFTER_DAYS) return;
        uint256 due = _dueTs(pools[i].getLoan(id));
        if (due != 0) _warpTo(due + 91 days + bound(seed, 0, 10 days));
    }

    function _freshRef(string memory tag) internal returns (bytes32) {
        return keccak256(abi.encode(tag, ++refCounter));
    }

    function _freshLoanId() internal returns (bytes32) {
        return keccak256(abi.encode("loan", ++loanCounter));
    }

    function _skip() internal {
        ++skipped;
    }

    // =============================================================================================
    // Calls and oracle
    // =============================================================================================

    function _call(address actor, address target, bytes memory data) internal returns (bool ok, bytes4 sel) {
        _collect();
        vm.prank(actor);
        bytes memory ret;
        (ok, ret) = target.call(data);
        // Foundry also records the logs of a call that reverted; on chain they never happened, so drop them.
        if (!ok) vm.getRecordedLogs();
        if (!ok && ret.length >= 4) sel = bytes4(ret);
    }

    function _none() internal pure returns (bytes4[] memory r) {
        r = new bytes4[](0);
    }

    function _a(bytes4 x) internal pure returns (bytes4[] memory r) {
        r = new bytes4[](1);
        r[0] = x;
    }

    function _a(bytes4 x, bytes4 y) internal pure returns (bytes4[] memory r) {
        r = new bytes4[](2);
        r[0] = x;
        r[1] = y;
    }

    function _a(bytes4 x, bytes4 y, bytes4 z) internal pure returns (bytes4[] memory r) {
        r = new bytes4[](3);
        r[0] = x;
        r[1] = y;
        r[2] = z;
    }

    function _a(bytes4 x, bytes4 y, bytes4 z, bytes4 w) internal pure returns (bytes4[] memory r) {
        r = new bytes4[](4);
        r[0] = x;
        r[1] = y;
        r[2] = z;
        r[3] = w;
    }

    function _a(bytes4 x, bytes4 y, bytes4 z, bytes4 w, bytes4 v) internal pure returns (bytes4[] memory r) {
        r = new bytes4[](5);
        r[0] = x;
        r[1] = y;
        r[2] = z;
        r[3] = w;
        r[4] = v;
    }

    function _a(bytes4 x, bytes4 y, bytes4 z, bytes4 w, bytes4 v, bytes4 u) internal pure returns (bytes4[] memory r) {
        r = new bytes4[](6);
        r[0] = x;
        r[1] = y;
        r[2] = z;
        r[3] = w;
        r[4] = v;
        r[5] = u;
    }

    function _contains(bytes4[] memory list, bytes4 sel) internal pure returns (bool) {
        for (uint256 k; k < list.length; ++k) {
            if (list[k] == sel) return true;
        }
        return false;
    }

    /// @dev Compares a call's outcome with the oracle. A legitimate call must succeed; an illegitimate call must
    ///      revert, with one of `allowed` when given. Panics and empty reverts are never expected.
    function _settle(string memory name, uint8 cat, bool ok, bytes4 sel, bool legit, bytes4[] memory allowed) internal {
        if (!nameKnown[name]) {
            nameKnown[name] = true;
            names.push(name);
        }
        if (ok) {
            if (legit) {
                ++okCount[name];
            } else {
                ++violations[cat];
                lastViolation = name;
            }
            return;
        }
        ++revertCount[name];
        if (revertSelectorCount[sel]++ == 0) revertSelectors.push(sel);
        if (sel == PANIC || sel == bytes4(0)) {
            ++panicCount;
            _unexpected(name, sel);
        } else if (legit || (allowed.length != 0 && !_contains(allowed, sel))) {
            _unexpected(name, sel);
        }
    }

    function _unexpected(string memory name, bytes4 sel) internal {
        ++unexpectedReverts;
        lastUnexpected = string.concat(name, " ", vm.toString(abi.encodePacked(sel)));
    }

    // =============================================================================================
    // Observation
    // =============================================================================================

    function _begin() internal {
        vm.recordLogs();
        delete tmpApprovals;
        repayDelta[0] = 0;
        repayDelta[1] = 0;
        snapValue[0] = pools[0].poolValue();
        snapValue[1] = pools[1].poolValue();
    }

    /// @dev Processes the action's logs, checks the pool value moved exactly as the action's events say, and
    ///      records every loan status change.
    function _end(uint256 i, int256 expected) internal {
        _collect();
        for (uint256 p; p < 2; ++p) {
            int256 delta = int256(pools[p].poolValue()) - int256(snapValue[p]);
            int256 want = (p == i ? expected : int256(0)) + repayDelta[p];
            if (delta != want) {
                poolValueViolation = true;
                lastViolation = "poolValue";
            }
        }
        uint256 n = allLoans.length;
        for (uint256 k; k < n; ++k) {
            _obs(allLoans[k]);
        }
    }

    function _obs(bytes32 id) internal {
        LoanGhost storage g = lg[id];
        if (!g.tracked) return;
        LoanStatus current = pools[g.pool].getLoan(id).status;
        if (current == g.last) return;
        seenTransition[uint8(g.last)][uint8(current)] = true;
        g.last = current;
        if (uint8(current) >= uint8(LoanStatus.Active)) g.everActive = true;
    }

    /// @dev Records a transition that leaves the status unchanged (Restructured to Restructured and so on).
    function _sameStatus(bytes32 id, LoanStatus before) internal {
        if (pools[lg[id].pool].getLoan(id).status == before) seenTransition[uint8(before)][uint8(before)] = true;
    }

    function _collect() internal {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 k; k < logs.length; ++k) {
            Vm.Log memory l = logs[k];
            if (l.topics.length == 0) continue;
            if (l.emitter == address(token)) {
                _onTokenLog(l);
            } else if (l.emitter == address(factory)) {
                _onFactoryLog(l);
            } else if (l.emitter == address(attestations)) {
                if (l.topics[0] == T_ATTEST) {
                    if (nullifierSeen[l.topics[1]]) nullifierReuse = true;
                    nullifierSeen[l.topics[1]] = true;
                }
            } else {
                for (uint256 i; i < 2; ++i) {
                    if (l.emitter == address(pools[i])) _onPoolLog(i, l);
                    else if (l.emitter == address(govs[i])) _onGovLog(i, l);
                }
            }
        }
    }

    function _onTokenLog(Vm.Log memory l) internal {
        bytes32 t0 = l.topics[0];
        if (t0 == T_TRANSFER) {
            address from = address(uint160(uint256(l.topics[1])));
            address to = address(uint160(uint256(l.topics[2])));
            uint256 value = abi.decode(l.data, (uint256));
            for (uint256 i; i < 2; ++i) {
                if (from == address(pools[i])) _outflow(i, to, value);
                if (to == address(pools[i])) {
                    if (from == address(0)) mintedIn[i] += value;
                    else nonMintInflow = true;
                }
            }
        } else if (t0 == T_POOL_MINT) {
            _useRef(l.topics[2]);
        } else if (t0 == T_BURN) {
            _useRef(l.topics[3]);
        }
    }

    function _useRef(bytes32 ref) internal {
        if (refSeen[ref]) refReuse = true;
        refSeen[ref] = true;
        usedRefs.push(ref);
    }

    function _outflow(uint256 i, address to, uint256 value) internal {
        totalOut[i] += value;
        if (!outSeen[i][to]) {
            outSeen[i][to] = true;
            outRecipients[i].push(to);
        }
        outTo[i][to] += value;
        address govRamp = govs[i].offRamp();
        if (to == pools[i].feeRecipient()) feeOut[i] += value;
        else if (offRampEver[i][to]) rampOut[i] += value;
        else otherOut[i] += value;
        if (to != pools[i].feeRecipient() && to != govRamp) badOutflow = true;
    }

    function _onFactoryLog(Vm.Log memory l) internal {
        bytes32 t0 = l.topics[0];
        if (t0 == T_SCORE) {
            uint256 nonce = uint256(l.topics[2]);
            if (scoreNonceSeen[nonce]) nonceReuse = true;
            scoreNonceSeen[nonce] = true;
            lastScoreNonce = nonce;
        } else if (t0 == T_LOANID) {
            if (loanIdSeen[l.topics[1]]) loanIdReuse = true;
            loanIdSeen[l.topics[1]] = true;
        }
    }

    function _onPoolLog(uint256 i, Vm.Log memory l) internal {
        bytes32 t0 = l.topics[0];
        if (t0 == T_REPAID) {
            LoanGhost storage g = lg[l.topics[1]];
            (uint256 amount, uint256 principalPart, uint256 interestPart, uint256 fee,) =
                abi.decode(l.data, (uint256, uint256, uint256, uint256, bytes32));
            uint256 cap = interestPart * govs[i].getParams().serviceFeeBps / Limits.BPS;
            if (fee > cap || principalPart + interestPart != amount) feeViolation = true;
            g.paid += amount;
            g.interest += interestPart;
            g.fee += fee;
            g.feeCap += cap;
            feeTotal[i] += fee;
            repayDelta[i] += int256(interestPart) - int256(fee);
        } else if (t0 == T_DISBURSED) {
            (uint256 principal,,) = abi.decode(l.data, (uint256, uint256, bytes32));
            disbursedTotal[i] += principal;
        } else if (t0 == T_WD_REQ) {
            _onWithdrawalRequested(i, l);
        } else if (t0 == T_WD_EXEC) {
            uint256 idx = wdIdx[_key(i, l.topics[1])];
            (uint256 amount, address ramp) = abi.decode(l.data, (uint256, address));
            withdrawnTotal[i] += amount;
            if (idx == 0) {
                unknownExecution = true;
                return;
            }
            WithdrawalGhost storage w = wds[idx - 1];
            if (w.executed || w.cancelled) doubleExecution = true;
            w.executed = true;
            w.executedAt = block.timestamp;
            w.recipient = ramp;
        } else if (t0 == T_WD_CANCEL) {
            uint256 idx = wdIdx[_key(i, l.topics[1])];
            if (idx == 0) {
                unknownExecution = true;
                return;
            }
            WithdrawalGhost storage w = wds[idx - 1];
            if (w.executed || w.cancelled) doubleExecution = true;
            w.cancelled = true;
        }
    }

    function _onWithdrawalRequested(uint256 i, Vm.Log memory l) internal {
        bytes32 id = l.topics[1];
        (uint256 amount,, uint256 executableAt) = abi.decode(l.data, (uint256, bytes32, uint256));
        (address a, address b) = _signersFor(address(govs[i]), id, uint8(Action.Withdraw));
        wds.push(
            WithdrawalGhost({
                pool: uint8(i),
                id: id,
                requestedAt: block.timestamp,
                delay: govs[i].getParams().withdrawDelay,
                executableAt: executableAt,
                amount: amount,
                offRamp: pools[i].withdrawalOffRamp(id),
                signerA: a,
                signerB: b,
                roleA: govs[i].roleOf(a),
                roleB: govs[i].roleOf(b),
                executed: false,
                cancelled: false,
                executedAt: 0,
                recipient: address(0)
            })
        );
        wdIdx[_key(i, id)] = wds.length;
    }

    function _signersFor(address gov, bytes32 subject, uint8 action) internal view returns (address a, address b) {
        for (uint256 k; k < tmpApprovals.length; ++k) {
            ApprovalSeen storage s = tmpApprovals[k];
            if (s.emitter != gov || s.subject != subject || s.action != action) continue;
            if (a == address(0)) a = s.signer;
            else if (b == address(0)) b = s.signer;
        }
    }

    function _onGovLog(uint256 i, Vm.Log memory l) internal {
        bytes32 t0 = l.topics[0];
        if (t0 == T_APPROVAL_USED) {
            address signer = address(uint160(uint256(l.topics[1])));
            uint256 nonce = abi.decode(l.data, (uint256));
            if (nonceSeen[l.emitter][signer][nonce]) nonceReuse = true;
            nonceSeen[l.emitter][signer][nonce] = true;
            lastUsedNonce[l.emitter][signer] = nonce;
            tmpApprovals.push(
                ApprovalSeen({
                    emitter: l.emitter, signer: signer, action: uint8(uint256(l.topics[2])), subject: l.topics[3]
                })
            );
        } else if (t0 == T_OFFRAMP_SET) {
            offRampEver[i][address(uint160(uint256(l.topics[1])))] = true;
        } else if (t0 == T_CHG_PROPOSED || t0 == T_CHG_EXECUTED || t0 == T_CHG_CANCELLED) {
            _onChangeLog(i, l, t0);
        } else if (t0 == T_REC_PROPOSED || t0 == T_REC_EXECUTED || t0 == T_REC_CANCELLED) {
            _onRecoveryLog(i, l, t0);
        }
    }

    function _onChangeLog(uint256 i, Vm.Log memory l, bytes32 t0) internal {
        bytes32 id = l.topics[1];
        if (t0 == T_CHG_PROPOSED) {
            ChangeKind kind = ChangeKind(uint256(l.topics[2]));
            (bytes memory payload, uint256 executableAt) = abi.decode(l.data, (bytes, uint256));
            if (_inCooldown(i, kind)) payoutProposedInCooldown = true;
            (address a, address b) = _signersFor(
                address(govs[i]), keccak256(abi.encode(kind, keccak256(payload))), uint8(Action.ProposeChange)
            );
            chs.push(
                ChangeGhost({
                    pool: uint8(i),
                    id: id,
                    kind: kind,
                    proposedAt: block.timestamp,
                    executableAt: executableAt,
                    epoch: epoch[i],
                    signerA: a,
                    signerB: b,
                    roleA: govs[i].roleOf(a),
                    roleB: govs[i].roleOf(b),
                    executed: false,
                    cancelled: false,
                    executedAt: 0
                })
            );
            chIdx[_key(i, id)] = chs.length;
            return;
        }
        uint256 idx = chIdx[_key(i, id)];
        if (idx == 0) {
            unknownExecution = true;
            return;
        }
        ChangeGhost storage c = chs[idx - 1];
        if (t0 == T_CHG_EXECUTED) {
            if (c.executed || c.cancelled) doubleExecution = true;
            if (c.epoch != epoch[i]) staleChangeExecuted = true;
            c.executed = true;
            c.executedAt = block.timestamp;
        } else {
            c.cancelled = true;
        }
    }

    function _onRecoveryLog(uint256 i, Vm.Log memory l, bytes32 t0) internal {
        bytes32 id = l.topics[1];
        if (t0 == T_REC_PROPOSED) {
            recs.push(
                RecoveryGhost({
                    pool: uint8(i),
                    id: id,
                    targetSet: 1 - activeSet[i],
                    proposedAt: block.timestamp,
                    executableAt: abi.decode(l.data, (uint256)),
                    executed: false,
                    cancelled: false,
                    executedAt: 0
                })
            );
            recIdx[_key(i, id)] = recs.length;
            return;
        }
        uint256 idx = recIdx[_key(i, id)];
        if (idx == 0) {
            unknownExecution = true;
            return;
        }
        RecoveryGhost storage r = recs[idx - 1];
        if (t0 == T_REC_EXECUTED) {
            if (r.executed || r.cancelled) doubleExecution = true;
            r.executed = true;
            r.executedAt = block.timestamp;
            lastRecoveryAt[i] = block.timestamp;
            ++epoch[i];
            activeSet[i] = r.targetSet;
        } else {
            r.cancelled = true;
        }
    }

    // =============================================================================================
    // Views for {PoolInvariants}
    // =============================================================================================

    function poolAt(uint256 i) external view returns (KoperasiPool) {
        return pools[i];
    }

    function governanceAt(uint256 i) external view returns (PoolGovernance) {
        return govs[i];
    }

    function tokenContract() external view returns (MockIDRX) {
        return token;
    }

    function loanCount() external view returns (uint256) {
        return allLoans.length;
    }

    function loanIdAt(uint256 k) external view returns (bytes32) {
        return allLoans[k];
    }

    function loanGhostOf(bytes32 id) external view returns (LoanGhost memory) {
        return lg[id];
    }

    function withdrawalCount() external view returns (uint256) {
        return wds.length;
    }

    function withdrawalAt(uint256 k) external view returns (WithdrawalGhost memory) {
        return wds[k];
    }

    function changeCount() external view returns (uint256) {
        return chs.length;
    }

    function changeAt(uint256 k) external view returns (ChangeGhost memory) {
        return chs[k];
    }

    function recoveryCount() external view returns (uint256) {
        return recs.length;
    }

    function recoveryAt(uint256 k) external view returns (RecoveryGhost memory) {
        return recs[k];
    }

    function outRecipientCount(uint256 i) external view returns (uint256) {
        return outRecipients[i].length;
    }

    function outRecipientAt(uint256 i, uint256 k) external view returns (address) {
        return outRecipients[i][k];
    }

    function offRampCandidate(uint256 k) external view returns (address) {
        return offRampCands[k];
    }

    function signerAddress(uint256 set, uint256 role) external view returns (address) {
        return setAddr[set][role];
    }

    /// @dev Every address that must never receive pool tokens: the privileged actors, the signers and the services.
    function watchedAddresses() external view returns (address[] memory list) {
        list = new address[](13);
        list[0] = operatorAddr;
        list[1] = adminAddr;
        list[2] = bridgeAddr;
        list[3] = pauserAddr;
        list[4] = stranger;
        list[5] = scorerAddr;
        list[6] = attestorAddr;
        for (uint256 k; k < 3; ++k) {
            list[7 + k] = setAddr[0][k];
        }
        list[10] = setAddr[1][0];
        list[11] = setAddr[1][1];
        list[12] = setAddr[1][2];
    }

    function actionNames() external view returns (string[] memory) {
        return names;
    }

    function revertSelectorList() external view returns (bytes4[] memory) {
        return revertSelectors;
    }
}
