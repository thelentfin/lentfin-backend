const db = require("../db");

let schemaPromise = null;

const PAYOUT_PERMISSIONS = [
  "VIEW_DSA_PAYOUTS",
  "VIEW_SUB_DSA_PAYOUTS",
  "CREATE_PAYOUT",
  "ADD_PAYMENT_ENTRY",
  "EDIT_PAYOUT",
  "APPROVE_PAYOUT",
  "PRINT_RECEIPT",
  "DOWNLOAD_PDF",
  "BULK_PAYOUT_CREATION",
  "VIEW_PAYMENT_HISTORY",
  "REVERSE_PAYMENT",
  "VIEW_PARTNER_BANK_DETAILS",
  "APPROVE_OVERPAYMENT_ADJUSTMENT",
];

const DEFAULT_ROLE_PERMISSION_MATRIX = {
  admin: PAYOUT_PERMISSIONS,
  finance: [
    "VIEW_DSA_PAYOUTS",
    "VIEW_SUB_DSA_PAYOUTS",
    "CREATE_PAYOUT",
    "ADD_PAYMENT_ENTRY",
    "EDIT_PAYOUT",
    "APPROVE_PAYOUT",
    "PRINT_RECEIPT",
    "DOWNLOAD_PDF",
    "BULK_PAYOUT_CREATION",
    "VIEW_PAYMENT_HISTORY",
    "REVERSE_PAYMENT",
    "VIEW_PARTNER_BANK_DETAILS",
    "APPROVE_OVERPAYMENT_ADJUSTMENT",
  ],
  operations: [
    "VIEW_DSA_PAYOUTS",
    "VIEW_SUB_DSA_PAYOUTS",
    "CREATE_PAYOUT",
    "ADD_PAYMENT_ENTRY",
    "PRINT_RECEIPT",
    "DOWNLOAD_PDF",
    "VIEW_PAYMENT_HISTORY",
  ],
  auditor: [
    "VIEW_DSA_PAYOUTS",
    "VIEW_SUB_DSA_PAYOUTS",
    "PRINT_RECEIPT",
    "DOWNLOAD_PDF",
    "VIEW_PAYMENT_HISTORY",
  ],
};

function runSql(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.query(sql, params, (err, results) => {
      if (err) reject(err);
      else resolve(results);
    });
  });
}

/**
 * Ensures all tables, foreign keys, indexes, and default RBAC permissions
 * required by the DSA & Sub-DSA Payout Management module exist.
 * Idempotent and non-destructive to existing settlement data.
 */
async function ensurePayoutManagementSchema() {
  if (schemaPromise) return schemaPromise;

  schemaPromise = (async () => {
    // 1. Concurrency-safe voucher & receipt sequence table
    await runSql(`
      CREATE TABLE IF NOT EXISTS payout_voucher_sequences (
        seq_key VARCHAR(40) NOT NULL PRIMARY KEY,
        last_number INT UNSIGNED NOT NULL DEFAULT 0,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // 2. Main DSA payouts table
    await runSql(`
      CREATE TABLE IF NOT EXISTS dsa_payouts (
        id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        case_id INT UNSIGNED NOT NULL,
        settlement_id INT UNSIGNED NOT NULL,
        voucher_number VARCHAR(50) NOT NULL,
        dsa_partner_id INT UNSIGNED NOT NULL,
        commission_percentage DECIMAL(5,2) NOT NULL DEFAULT 0.00,
        total_payout_amount DECIMAL(15,2) NOT NULL,
        total_paid_amount DECIMAL(15,2) NOT NULL DEFAULT 0.00,
        remaining_amount DECIMAL(15,2) NOT NULL,
        payment_status ENUM('Pending','Partially Paid','Fully Paid') NOT NULL DEFAULT 'Pending',
        is_adjustment_approved TINYINT(1) NOT NULL DEFAULT 0,
        adjustment_reason TEXT NULL,
        latest_payment_date DATE NULL,
        remarks TEXT NULL,
        created_by INT NULL,
        approved_by INT NULL,
        approved_at DATETIME NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_dsa_payout_voucher (voucher_number),
        UNIQUE KEY uq_dsa_payout_case_partner (case_id, dsa_partner_id),
        UNIQUE KEY uq_dsa_payout_settlement (settlement_id),
        INDEX idx_dsa_payout_status (payment_status),
        INDEX idx_dsa_payout_partner (dsa_partner_id),
        INDEX idx_dsa_payout_latest_date (latest_payment_date),
        CONSTRAINT fk_dsa_payouts_case FOREIGN KEY (case_id) REFERENCES loan_cases(id) ON UPDATE CASCADE ON DELETE RESTRICT,
        CONSTRAINT fk_dsa_payouts_settlement FOREIGN KEY (settlement_id) REFERENCES loan_case_payments(id) ON UPDATE CASCADE ON DELETE RESTRICT,
        CONSTRAINT fk_dsa_payouts_partner FOREIGN KEY (dsa_partner_id) REFERENCES dsa_users(id) ON UPDATE CASCADE ON DELETE RESTRICT,
        CONSTRAINT fk_dsa_payouts_created_by FOREIGN KEY (created_by) REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL,
        CONSTRAINT fk_dsa_payouts_approved_by FOREIGN KEY (approved_by) REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // 3. Independent Sub-DSA payouts table
    await runSql(`
      CREATE TABLE IF NOT EXISTS sub_dsa_payouts (
        id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        case_id INT UNSIGNED NOT NULL,
        settlement_id INT UNSIGNED NOT NULL,
        voucher_number VARCHAR(50) NOT NULL,
        dsa_partner_id INT UNSIGNED NOT NULL,
        sub_dsa_partner_id INT UNSIGNED NOT NULL,
        commission_percentage DECIMAL(5,2) NOT NULL DEFAULT 0.00,
        total_payout_amount DECIMAL(15,2) NOT NULL,
        total_paid_amount DECIMAL(15,2) NOT NULL DEFAULT 0.00,
        remaining_amount DECIMAL(15,2) NOT NULL,
        payment_status ENUM('Pending','Partially Paid','Fully Paid') NOT NULL DEFAULT 'Pending',
        is_adjustment_approved TINYINT(1) NOT NULL DEFAULT 0,
        adjustment_reason TEXT NULL,
        latest_payment_date DATE NULL,
        remarks TEXT NULL,
        created_by INT NULL,
        approved_by INT NULL,
        approved_at DATETIME NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_sub_dsa_payout_voucher (voucher_number),
        UNIQUE KEY uq_sub_dsa_payout_case_partner (case_id, sub_dsa_partner_id),
        UNIQUE KEY uq_sub_dsa_payout_settlement (settlement_id),
        INDEX idx_sub_dsa_payout_status (payment_status),
        INDEX idx_sub_dsa_payout_main_dsa (dsa_partner_id),
        INDEX idx_sub_dsa_payout_partner (sub_dsa_partner_id),
        INDEX idx_sub_dsa_payout_latest_date (latest_payment_date),
        CONSTRAINT fk_sub_dsa_payouts_case FOREIGN KEY (case_id) REFERENCES loan_cases(id) ON UPDATE CASCADE ON DELETE RESTRICT,
        CONSTRAINT fk_sub_dsa_payouts_settlement FOREIGN KEY (settlement_id) REFERENCES loan_case_payments(id) ON UPDATE CASCADE ON DELETE RESTRICT,
        CONSTRAINT fk_sub_dsa_payouts_main_dsa FOREIGN KEY (dsa_partner_id) REFERENCES dsa_users(id) ON UPDATE CASCADE ON DELETE RESTRICT,
        CONSTRAINT fk_sub_dsa_payouts_partner FOREIGN KEY (sub_dsa_partner_id) REFERENCES dsa_users(id) ON UPDATE CASCADE ON DELETE RESTRICT,
        CONSTRAINT fk_sub_dsa_payouts_created_by FOREIGN KEY (created_by) REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL,
        CONSTRAINT fk_sub_dsa_payouts_approved_by FOREIGN KEY (approved_by) REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // 4. Multi-entry payment tranches table (shared safely by payout_type discriminator)
    await runSql(`
      CREATE TABLE IF NOT EXISTS payout_payment_entries (
        id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        payout_type ENUM('DSA','SUB_DSA') NOT NULL,
        payout_id INT UNSIGNED NOT NULL,
        receipt_number VARCHAR(50) NOT NULL,
        payment_reference VARCHAR(100) NOT NULL,
        payment_date DATE NOT NULL,
        payment_mode ENUM('NEFT','RTGS','IMPS','UPI','Bank Transfer','Cheque','Cash','Other') NOT NULL,
        transaction_id VARCHAR(120) NULL,
        bank_name VARCHAR(150) NULL,
        account_details_snapshot VARCHAR(255) NULL,
        amount DECIMAL(15,2) NOT NULL,
        is_overpayment_adjustment TINYINT(1) NOT NULL DEFAULT 0,
        adjustment_note TEXT NULL,
        remarks TEXT NULL,
        payment_proof_url TEXT NULL,
        payment_proof_public_id VARCHAR(255) NULL,
        entry_status ENUM('COMPLETED','REVERSED') NOT NULL DEFAULT 'COMPLETED',
        reversed_by INT NULL,
        reversed_at DATETIME NULL,
        reversal_reason TEXT NULL,
        created_by INT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_payout_entry_receipt (receipt_number),
        UNIQUE KEY uq_payout_entry_ref (payout_type, payout_id, payment_reference),
        UNIQUE KEY uq_payout_entry_tx (payout_type, payout_id, transaction_id),
        INDEX idx_payout_entry_parent (payout_type, payout_id, entry_status),
        INDEX idx_payout_entry_date (payment_date),
        CONSTRAINT fk_payout_entries_created_by FOREIGN KEY (created_by) REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL,
        CONSTRAINT fk_payout_entries_reversed_by FOREIGN KEY (reversed_by) REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // 5. Financial payout audit logs table
    await runSql(`
      CREATE TABLE IF NOT EXISTS payout_audit_logs (
        id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        payout_type ENUM('DSA','SUB_DSA') NOT NULL,
        payout_id INT UNSIGNED NOT NULL,
        payment_entry_id INT UNSIGNED NULL,
        action VARCHAR(60) NOT NULL,
        old_values JSON NULL,
        new_values JSON NULL,
        reason TEXT NULL,
        performed_by INT NULL,
        performed_by_name VARCHAR(150) NULL,
        performed_by_role VARCHAR(60) NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_payout_audit_parent (payout_type, payout_id, created_at),
        INDEX idx_payout_audit_action (action),
        CONSTRAINT fk_payout_audit_performed_by FOREIGN KEY (performed_by) REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // 6. RBAC Role Permissions table
    await runSql(`
      CREATE TABLE IF NOT EXISTS payout_role_permissions (
        id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        role_name VARCHAR(60) NOT NULL,
        permission_key VARCHAR(80) NOT NULL,
        is_allowed TINYINT(1) NOT NULL DEFAULT 1,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_payout_role_perm (role_name, permission_key)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // Seed default permissions non-destructively (INSERT IGNORE preserves any custom overrides)
    for (const [roleName, perms] of Object.entries(DEFAULT_ROLE_PERMISSION_MATRIX)) {
      for (const permKey of PAYOUT_PERMISSIONS) {
        const isAllowed = perms.includes(permKey) ? 1 : 0;
        await runSql(
          `INSERT IGNORE INTO payout_role_permissions (role_name, permission_key, is_allowed) VALUES (?, ?, ?)`,
          [roleName, permKey, isAllowed]
        );
      }
    }
  })().catch((err) => {
    schemaPromise = null;
    throw err;
  });

  return schemaPromise;
}

module.exports = {
  ensurePayoutManagementSchema,
  PAYOUT_PERMISSIONS,
};
