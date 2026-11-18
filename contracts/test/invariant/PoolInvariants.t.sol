// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {console} from "forge-std/console.sol";
import {KoperasiPool} from "../../src/KoperasiPool.sol";
import {MockIDRX} from "../../src/MockIDRX.sol";
import {PoolGovernance} from "../../src/PoolGovernance.sol";
import {Loan} from "../../src/interfaces/IKoperasiPool.sol";
import {Grade, Limits, LoanStatus, SignerRole} from "../../src/types/LokarthaTypes.sol";
import {ChangeGhost, LoanGhost, PoolHandler, RecoveryGhost, WithdrawalGhost} from "./PoolHandler.sol";

/// @dev The 13 invariants of PRD 8.1, checked after every random action of {PoolHandler}.
contract PoolInvariantsTest is Test {
    PoolHandler internal h;
    MockIDRX internal token;

    function setUp() public {
        h = new PoolHandler();
        token = h.tokenContract();
        targetContract(address(h));

        bytes4[] memory selectors = new bytes4[](28);
        selectors[0] = h.deposit.selector;
        selectors[1] = h.repay.selector;
        selectors[2] = h.burnOffRamp.selector;
        selectors[3] = h.originate.selector;
        selectors[4] = h.attackApprove.selector;
        selectors[5] = h.rejectLoan.selector;
        selectors[6] = h.confirmTerms.selector;
        selectors[7] = h.cancelLoan.selector;
        selectors[8] = h.disburse.selector;
        selectors[9] = h.restructure.selector;
        selectors[10] = h.markDefault.selector;
        selectors[11] = h.writeDown.selector;
        selectors[12] = h.requestWithdrawal.selector;
        selectors[13] = h.executeWithdrawal.selector;
        selectors[14] = h.cancelWithdrawal.selector;
        selectors[15] = h.proposeChange.selector;
        selectors[16] = h.executeChange.selector;
        selectors[17] = h.cancelChange.selector;
        selectors[18] = h.proposeRecovery.selector;
        selectors[19] = h.executeRecovery.selector;
        selectors[20] = h.cancelRecovery.selector;
        selectors[21] = h.pause.selector;
        selectors[22] = h.unpause.selector;
        selectors[23] = h.pauseAll.selector;
        selectors[24] = h.unpauseAll.selector;
        selectors[25] = h.warp.selector;
        selectors[26] = h.attackToken.selector;
        selectors[27] = h.attackFactory.selector;
        targetSelector(FuzzSelector({addr: address(h), selectors: selectors}));
    }

    // -- 1 ------------------------------------------------------------------------------------

    /// @dev Token balance of each pool = idle cash + pending withdrawals, and it equals what the bridge minted in
    ///      minus what left through observed transfers.
    function invariant_01_balanceEqualsIdlePlusPending() public view {
        for (uint256 i; i < 2; ++i) {
            KoperasiPool pool = h.poolAt(i);
            assertEq(token.balanceOf(address(pool)), pool.idleCash() + pool.pendingWithdrawals(), "escrow");
            assertEq(token.balanceOf(address(pool)), h.mintedIn(i) - h.totalOut(i), "ghost balance");
        }
    }

    // -- 2 ------------------------------------------------------------------------------------

    /// @dev Pool value moved by exactly the events of deposit, repay (fee included), writeDown, request and cancel
    ///      withdrawal, in every action, and by nothing else.
    function invariant_02_poolValueMovesOnlyWhereAllowed() public view {
        assertFalse(h.poolValueViolation(), "pool value moved outside an allowed action");
        assertFalse(h.feeViolation(), "fee above serviceFeeBps of the interest part");
    }

    // -- 3 ------------------------------------------------------------------------------------

    /// @dev Every token that ever left a pool went to an off-ramp governance registered or to the fee recipient,
    ///      through disbursement, executed withdrawal or fee, and nothing entered a pool except by bridge mint.
    function invariant_03_outflowOnlyToOffRampOrFeeRecipient() public view {
        for (uint256 i; i < 2; ++i) {
            address feeRecipient = h.poolAt(i).feeRecipient();
            uint256 count = h.outRecipientCount(i);
            for (uint256 k; k < count; ++k) {
                address to = h.outRecipientAt(i, k);
                assertTrue(to == feeRecipient || h.offRampEver(i, to), "outflow to a stranger");
            }
            assertEq(h.otherOut(i), 0, "other outflow");
            assertEq(h.rampOut(i), h.disbursedTotal(i) + h.withdrawnTotal(i), "off-ramp outflow vs disburse+withdraw");
            assertEq(h.feeOut(i), h.feeTotal(i), "fee outflow vs fee events");
        }
        assertFalse(h.badOutflow(), "outflow not to the current off-ramp or fee recipient");
        assertFalse(h.nonMintInflow(), "tokens entered a pool without a bridge mint");
        assertEq(h.violations(h.CAT_AUTH()), 0, "unauthorized call succeeded");
    }

    // -- 4 ------------------------------------------------------------------------------------

    /// @dev A loan that was ever Active went through a valid scorer signature, an Officer approval, a Manager
    ///      approval above the single-approval limit, and has a terms commitment. Approved loans only come from
    ///      the legitimate approval path.
    function invariant_04_activeLoansHaveScoreApprovalsAndTerms() public view {
        for (uint256 k; k < h.loanCount(); ++k) {
            bytes32 id = h.loanIdAt(k);
            LoanGhost memory g = h.loanGhostOf(id);
            Loan memory loan = h.poolAt(g.pool).getLoan(id);
            if (_wasApproved(loan.status)) assertTrue(g.legitApproved, "approved outside the approval path");
            if (g.everActive || loan.status == LoanStatus.Active) {
                assertTrue(g.scoreSigned, "active without scorer signature");
                assertTrue(g.officerApproved, "active without officer approval");
                assertTrue(!g.managerRequired || g.managerApproved, "active without manager approval");
                assertTrue(loan.termsCommitment != bytes32(0), "active without terms commitment");
                assertTrue(loan.decisionCommitment != bytes32(0), "active without decision commitment");
                assertTrue(loan.attestationsHash != bytes32(0), "active without attestations");
            }
        }
        assertEq(h.violations(h.CAT_APPROVE()), 0, "a broken approval was accepted");
    }

    // -- 5 ------------------------------------------------------------------------------------

    /// @dev No counter underflowed (no panic), idle cash is covered by the balance, and an approved principal never
    ///      exceeded maxLoanBps of the pool value at approval time.
    function invariant_05_noUnderflowAndPrincipalWithinPoolShare() public view {
        assertEq(h.panicCount(), 0, "panic (underflow or overflow)");
        for (uint256 i; i < 2; ++i) {
            assertLe(h.poolAt(i).idleCash(), token.balanceOf(address(h.poolAt(i))), "idle above balance");
        }
        for (uint256 k; k < h.loanCount(); ++k) {
            LoanGhost memory g = h.loanGhostOf(h.loanIdAt(k));
            if (!g.legitApproved) continue;
            assertLe(g.principal * Limits.BPS, uint256(g.maxLoanBps) * g.poolValueAtApprove, "principal above share");
        }
    }

    // -- 6 ------------------------------------------------------------------------------------

    /// @dev Every executed withdrawal had a Manager and a Supervisor at two different addresses, waited out the
    ///      delay and paid the off-ramp registered at request time.
    function invariant_06_withdrawalsNeedTwoSignersAndDelay() public view {
        for (uint256 k; k < h.withdrawalCount(); ++k) {
            WithdrawalGhost memory w = h.withdrawalAt(k);
            assertTrue(w.signerA != address(0) && w.signerA != w.signerB, "signers not distinct");
            assertTrue(w.roleA == SignerRole.Manager && w.roleB == SignerRole.Supervisor, "wrong signer roles");
            assertEq(w.executableAt, w.requestedAt + w.delay, "ready time");
            if (!w.executed) continue;
            assertGe(w.executedAt, w.requestedAt + w.delay, "executed before the delay");
            assertEq(w.recipient, w.offRamp, "paid another address than the registered off-ramp");
        }
        assertEq(h.violations(h.CAT_WITHDRAW()), 0, "a withdrawal rule was bypassed");
        assertFalse(h.doubleExecution(), "double execution");
        assertFalse(h.unknownExecution(), "execution of an unknown request");
    }

    // -- 7 ------------------------------------------------------------------------------------

    /// @dev Governance changes take effect at least 72 hours after proposal and recoveries after 7 days; changes
    ///      need a Manager and a Supervisor; a change of a replaced signer set never executes.
    function invariant_07_changesAndRecoveriesWaitOutTheirDelay() public view {
        for (uint256 k; k < h.changeCount(); ++k) {
            ChangeGhost memory c = h.changeAt(k);
            assertEq(c.executableAt, c.proposedAt + Limits.CHANGE_DELAY, "change ready time");
            assertTrue(c.signerA != address(0) && c.signerA != c.signerB, "change signers not distinct");
            assertTrue(c.roleA == SignerRole.Manager && c.roleB == SignerRole.Supervisor, "change signer roles");
            if (c.executed) assertGe(c.executedAt, c.proposedAt + Limits.CHANGE_DELAY, "change before 72 hours");
        }
        for (uint256 k; k < h.recoveryCount(); ++k) {
            RecoveryGhost memory r = h.recoveryAt(k);
            assertEq(r.executableAt, r.proposedAt + Limits.RECOVERY_DELAY, "recovery ready time");
            if (r.executed) assertGe(r.executedAt, r.proposedAt + Limits.RECOVERY_DELAY, "recovery before 7 days");
        }
        assertEq(h.violations(h.CAT_GOV()), 0, "a governance rule was bypassed");
        assertFalse(h.staleChangeExecuted(), "a change of a replaced signer set executed");
    }

    // -- 8 ------------------------------------------------------------------------------------

    /// @dev No bridge reference, approval nonce, score nonce, attestation nullifier or loan id was ever accepted
    ///      twice, and every attempt to reuse one reverted.
    function invariant_08_refsNoncesAndNullifiersUsedOnce() public view {
        assertFalse(h.refReuse(), "bridge reference reused");
        assertFalse(h.nonceReuse(), "nonce reused");
        assertFalse(h.nullifierReuse(), "nullifier reused");
        assertFalse(h.loanIdReuse(), "loan id reused");
        assertEq(h.violations(h.CAT_REUSE()), 0, "a reuse attempt succeeded");
    }

    // -- 9 ------------------------------------------------------------------------------------

    /// @dev A loan never receives more than totalDue, never has more principal returned than lent, and the fee
    ///      stays within serviceFeeBps of the interest part.
    function invariant_09_paidWithinTotalDueAndFeeWithinCap() public view {
        for (uint256 k; k < h.loanCount(); ++k) {
            bytes32 id = h.loanIdAt(k);
            LoanGhost memory g = h.loanGhostOf(id);
            Loan memory loan = h.poolAt(g.pool).getLoan(id);
            assertLe(loan.paid, loan.totalDue, "paid above totalDue");
            assertLe(loan.principalRepaid + loan.writtenDown, loan.principal, "principal out of range");
            assertEq(g.paid, loan.paid, "ghost paid");
            assertLe(g.fee, g.feeCap, "fee above cap");
        }
    }

    // -- 10 -----------------------------------------------------------------------------------

    /// @dev Every observed status transition is an edge of the PRD 7.6 diagram.
    function invariant_10_onlyDiagramTransitions() public view {
        for (uint256 from; from < 11; ++from) {
            for (uint256 to; to < 11; ++to) {
                if (h.seenTransition(from, to)) assertTrue(_edge(from, to), "transition outside the diagram");
            }
        }
        assertEq(h.violations(h.CAT_STATE()), 0, "an illegal state change succeeded");
    }

    // -- 11 -----------------------------------------------------------------------------------

    /// @dev No loan that reached Approved (or later) has grade D.
    function invariant_11_noApprovedLoanWithGradeD() public view {
        for (uint256 k; k < h.loanCount(); ++k) {
            bytes32 id = h.loanIdAt(k);
            Loan memory loan = h.poolAt(h.loanGhostOf(id).pool).getLoan(id);
            if (_wasApproved(loan.status)) assertTrue(loan.grade != Grade.D, "approved with grade D");
        }
    }

    // -- 12 -----------------------------------------------------------------------------------

    /// @dev Repayments never failed (paused or not), and a pending withdrawal could always be cancelled by a
    ///      signer, also while paused. Paused actions that must stop did stop.
    function invariant_12_repayAndCancelWorkWhilePaused() public view {
        assertEq(h.repayFailures(), 0, "repay failed");
        assertEq(h.pausedRepayFailures(), 0, "repay failed while paused");
        assertEq(h.cancelFailures(), 0, "cancel failed");
        assertEq(h.cancelWhilePausedFailures(), 0, "cancel failed while paused");
        assertEq(h.violations(h.CAT_PAUSE()), 0, "an action that must stop while paused succeeded");
    }

    // -- 13 -----------------------------------------------------------------------------------

    /// @dev OPERATOR, ADMIN, BRIDGE, PAUSER (taking turns or together), the stranger, the signers and the services
    ///      never received a token from a pool.
    function invariant_13_privilegedActorsNeverReceivePoolTokens() public view {
        address[] memory watched = h.watchedAddresses();
        for (uint256 i; i < 2; ++i) {
            for (uint256 k; k < watched.length; ++k) {
                assertEq(h.outTo(i, watched[k]), 0, "a watched address received pool tokens");
            }
        }
        assertEq(h.violations(h.CAT_AUTH()), 0, "unauthorized call succeeded");
    }

    // -- extras -------------------------------------------------------------------------------

    /// @dev No call the oracle called legitimate reverted, and no call it called illegitimate reverted for an
    ///      unexpected reason.
    function invariant_extra_noUnexpectedReverts() public view {
        assertEq(h.unexpectedReverts(), 0, h.lastUnexpected());
    }

    /// @dev Outstanding principal is the sum of what is still owed on the principal of every disbursed loan.
    function invariant_extra_outstandingPrincipalMatchesLoans() public view {
        uint256[2] memory sums;
        for (uint256 k; k < h.loanCount(); ++k) {
            bytes32 id = h.loanIdAt(k);
            uint8 pool = h.loanGhostOf(id).pool;
            Loan memory loan = h.poolAt(pool).getLoan(id);
            if (loan.disbursedAt != 0) sums[pool] += loan.principal - loan.principalRepaid - loan.writtenDown;
        }
        for (uint256 i; i < 2; ++i) {
            assertEq(h.poolAt(i).outstandingPrincipal(), sums[i], "outstanding principal");
        }
    }

    /// @dev The active signer set is registered with its roles in each governance and the other set is not.
    function invariant_extra_activeSignerSetIsRegistered() public view {
        for (uint256 i; i < 2; ++i) {
            PoolGovernance gov = h.governanceAt(i);
            uint256 active = h.activeSet(i);
            for (uint256 role; role < 3; ++role) {
                assertEq(uint8(gov.roleOf(h.signerAddress(active, role))), role + 1, "active signer role");
                assertEq(uint8(gov.roleOf(h.signerAddress(1 - active, role))), 0, "inactive signer registered");
            }
        }
    }

    /// @dev Prints what the last run exercised: `INVARIANT_SUMMARY=true forge test --match-path ... -vv`.
    function afterInvariant() public view {
        if (!vm.envOr("INVARIANT_SUMMARY", false)) return;
        string[] memory names = h.actionNames();
        for (uint256 k; k < names.length; ++k) {
            console.log(names[k], h.okCount(names[k]), h.revertCount(names[k]));
        }
        console.log("loans", h.loanCount());
        console.log("withdrawals", h.withdrawalCount());
        console.log("changes", h.changeCount());
        console.log("recoveries", h.recoveryCount());
        console.log("skipped", h.skipped());
        console.log("repaysWhilePaused", h.repaysWhilePaused());
        console.log("cancelsWhilePaused", h.cancelsWhilePaused());
        console.log("timestamp", block.timestamp);
    }

    // -- helpers ------------------------------------------------------------------------------

    function _wasApproved(LoanStatus s) internal pure returns (bool) {
        return s == LoanStatus.Approved || s == LoanStatus.Cancelled || s == LoanStatus.Active
            || s == LoanStatus.Restructured || s == LoanStatus.Repaid || s == LoanStatus.Defaulted
            || s == LoanStatus.WrittenOff;
    }

    /// @dev Edges of the PRD 7.6 status diagram, plus the self-transitions of Restructured and WrittenOff.
    function _edge(uint256 from, uint256 to) internal pure returns (bool) {
        LoanStatus f = LoanStatus(from);
        LoanStatus t = LoanStatus(to);
        if (f == LoanStatus.None) return t == LoanStatus.Submitted;
        if (f == LoanStatus.Submitted) return t == LoanStatus.UnderReview || t == LoanStatus.Rejected;
        if (f == LoanStatus.UnderReview) return t == LoanStatus.Approved || t == LoanStatus.Rejected;
        if (f == LoanStatus.Approved) return t == LoanStatus.Cancelled || t == LoanStatus.Active;
        if (f == LoanStatus.Active) {
            return t == LoanStatus.Repaid || t == LoanStatus.Restructured || t == LoanStatus.Defaulted;
        }
        if (f == LoanStatus.Restructured) {
            return t == LoanStatus.Repaid || t == LoanStatus.Defaulted || t == LoanStatus.Restructured;
        }
        if (f == LoanStatus.Defaulted) return t == LoanStatus.WrittenOff;
        if (f == LoanStatus.WrittenOff) return t == LoanStatus.WrittenOff;
        return false;
    }
}
