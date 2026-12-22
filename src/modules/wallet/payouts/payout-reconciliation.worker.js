import prisma from "../../../config/database.js";
import logger from "../../../config/logger.js";
import { refreshWalletWithdrawal } from "./payout.service.js";
import { getWithdrawalReconciliationDelayMs } from "./payout-reconciliation.utils.js";

/**
 * Automatically verifies existing provider transfers. This worker is strictly
 * read-only with respect to providers: it calls the status/verification APIs
 * through refreshWalletWithdrawal and NEVER submits or retries a transfer.
 *
 * Run one API instance for this in-process worker. Set
 * WALLET_WITHDRAWAL_RECONCILIATION_ENABLED=false on additional instances.
 */
export function startWalletWithdrawalReconciliationWorker({ intervalMs } = {}) {
  const enabled = String(process.env.WALLET_WITHDRAWAL_RECONCILIATION_ENABLED ?? "true").trim().toLowerCase() !== "false";
  if (!enabled) return () => {};

  const configured = Number(intervalMs ?? process.env.WALLET_WITHDRAWAL_RECONCILIATION_INTERVAL_MS ?? 300000);
  const delay = Number.isFinite(configured) ? Math.min(3600000, Math.max(60000, configured)) : 300000;
  let running = false;
  let stopped = false;

  const sweep = async () => {
    if (running || stopped) return;
    running = true;
    try {
      const now = new Date();
      const rows = await prisma.walletWithdrawal.findMany({
        where: {
          status: { in: ["PROCESSING", "REQUIRES_REVIEW"] },
          OR: [{ nextReconciliationAt: null }, { nextReconciliationAt: { lte: now } }],
        },
        select: { id: true, companyId: true, status: true, reconciliationAttempts: true },
        orderBy: [{ nextReconciliationAt: "asc" }, { createdAt: "asc" }],
        take: 25,
      });

      for (const row of rows) {
        if (stopped) break;
        const attempt = Number(row.reconciliationAttempts || 0) + 1;
        const nextReconciliationAt = new Date(Date.now() + getWithdrawalReconciliationDelayMs(attempt));
        // Compare-and-set claim prevents two worker loops from scheduling the
        // same row simultaneously. Duplicate verification is read-only anyway.
        const claimed = await prisma.walletWithdrawal.updateMany({
          where: { id: row.id, status: row.status, reconciliationAttempts: row.reconciliationAttempts || 0 },
          data: { reconciliationAttempts: { increment: 1 }, lastReconciledAt: new Date(), nextReconciliationAt },
        });
        if (!claimed.count) continue;
        try {
          await refreshWalletWithdrawal(row.companyId, row.id);
        } catch (error) {
          logger.warn({ withdrawalId: row.id, companyId: row.companyId, attempt, error: error?.message }, "Provider wallet withdrawal reconciliation failed; scheduled for a later status check");
        }
      }
    } catch (error) {
      logger.error({ error: error?.message }, "Provider wallet withdrawal reconciliation sweep failed");
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => { void sweep(); }, delay);
  timer.unref?.();
  void sweep();
  return () => { stopped = true; clearInterval(timer); };
}
