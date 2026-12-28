const db = require("../db");

let schemaPromise = null;

/**
 * Ensures loan_case_payments has is_dsa_payout_released and dsa_payout_released_at columns.
 * Caches the promise so the schema check executes at most once per server lifecycle.
 */
function ensureDsaPayoutSchema() {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      try {
        const [cols] = await db
          .promise()
          .query("SHOW COLUMNS FROM loan_case_payments LIKE 'is_dsa_payout_released'");

        if (!cols || cols.length === 0) {
          await db.promise().query(
            `ALTER TABLE loan_case_payments
             ADD COLUMN is_dsa_payout_released TINYINT(1) NOT NULL DEFAULT 0,
             ADD COLUMN dsa_payout_released_at DATETIME NULL`
          );
        }
      } catch (err) {
        // Reset promise so a transient error can retry on next request
        schemaPromise = null;
        console.error("ensureDsaPayoutSchema error:", err.message);
      }
    })();
  }
  return schemaPromise;
}

module.exports = { ensureDsaPayoutSchema };
