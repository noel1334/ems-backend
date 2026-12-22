import app from "./app.js";
import { env } from "./config/env.js";
import { connectDatabase, disconnectDatabase } from "./config/database.js";
import logger from "./config/logger.js";
import { bootstrapDemoData } from "./bootstrap/demo-bootstrap.js";
import { bootstrapRoleDefinitions } from "./bootstrap/role-bootstrap.js";
import { reconcilePayrollSalaryPermissions } from "./bootstrap/payroll-salary-permission-bootstrap.js";
import { reconcileDailyBonusPermissions } from "./bootstrap/daily-bonus-permission-bootstrap.js";
import { reconcileSalaryDeductionPermissions } from "./bootstrap/salary-deduction-permission-bootstrap.js";
import { startPayrollPayoutReconciliationWorker } from "./modules/payroll/payroll.payout.service.js";
import { startProviderFundingMonitor } from "./modules/wallet/funding/provider-funding-monitor.worker.js";
import { startWalletWithdrawalReconciliationWorker } from "./modules/wallet/payouts/payout-reconciliation.worker.js";

const startServer = async () => {
  try {
    await connectDatabase();
    await bootstrapRoleDefinitions();
    // Repair narrowly-scoped salary READ/UPDATE grants before accepting API traffic.
    // This also covers deployments that use `prisma db push` instead of SQL migrations.
    await reconcilePayrollSalaryPermissions();
    await reconcileDailyBonusPermissions();
    await reconcileSalaryDeductionPermissions();
    await bootstrapDemoData();

    const stopPayoutReconciliation = startPayrollPayoutReconciliationWorker();
    const stopProviderFundingMonitor = startProviderFundingMonitor();
    const stopWalletWithdrawalReconciliation = startWalletWithdrawalReconciliationWorker();
    const server = app.listen(env.PORT, () => {
      logger.info(`EMS API running on port ${env.PORT}`);
      logger.info(`Environment: ${env.NODE_ENV}`);
      logger.info("Payroll payout status reconciliation worker registered");
      logger.info("Company provider funding monitor registered");
      logger.info("Wallet withdrawal status reconciliation worker registered");
    });

    const shutdown = async (signal) => {
      logger.info(`${signal} received. Shutting down...`);

      stopPayoutReconciliation();
      stopProviderFundingMonitor();
      stopWalletWithdrawalReconciliation();
      server.close(async () => {
        await disconnectDatabase();

        logger.info("Database disconnected");
        logger.info("Server shut down successfully");

        process.exit(0);
      });
    };

    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGINT", () => shutdown("SIGINT"));
  } catch (error) {
    logger.error(error, "Failed to start EMS server");

    process.exit(1);
  }
};

startServer();
