const express = require("express");
const router = express.Router();
const multer = require("multer");
const db = require("../db");
const uploadToCloudinary = require("../utils/cloudinaryUpload");
const { logAuditAction } = require("../utils/auditLogger");
const { ensurePayoutManagementSchema } = require("../utils/ensurePayoutManagementSchema");
const { requirePayoutPermission } = require("../middleware/payoutPermissionMiddleware");

const ALLOWED_PAYMENT_MODES = [
  "NEFT",
  "RTGS",
  "IMPS",
  "UPI",
  "Bank Transfer",
  "Cheque",
  "Cash",
  "Other",
];

// ======================================================
// MULTER MEMORY STORAGE FOR PAYMENT PROOF ATTACHMENTS
// ======================================================
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = [
      "image/jpeg",
      "image/png",
      "image/webp",
      "application/pdf",
    ];
    if (allowed.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error("Only JPG, PNG, WEBP images or PDF files are allowed as payment proof."));
    }
  },
});

function handleProofUpload(req, res, next) {
  upload.single("paymentProof")(req, res, (err) => {
    if (err) {
      return res.status(400).json({
        status: false,
        message: err.message || "Invalid payment proof attachment.",
      });
    }
    return next();
  });
}

// ======================================================
// DECIMAL-SAFE MONETARY & DB TRANSACTION HELPERS
// ======================================================
function toPaise(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 100);
}

function fromPaise(paise) {
  return Number((Number(paise || 0) / 100).toFixed(2));
}

function roundMoney(val) {
  return fromPaise(toPaise(val));
}

function computeStatusFromPaise(totalPaise, paidPaise) {
  if (paidPaise <= 0) return "Pending";
  if (paidPaise < totalPaise) return "Partially Paid";
  return "Fully Paid";
}

function normalizePayoutType(raw) {
  const val = String(raw || "").trim().toUpperCase().replace(/-/g, "_");
  if (val === "DSA") return "DSA";
  if (val === "SUB_DSA" || val === "SUBDSA") return "SUB_DSA";
  return null;
}

function queryPool(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.query(sql, params, (err, results) => {
      if (err) reject(err);
      else resolve(results);
    });
  });
}

function queryConn(conn, sql, params = []) {
  return new Promise((resolve, reject) => {
    conn.query(sql, params, (err, results) => {
      if (err) reject(err);
      else resolve(results);
    });
  });
}

async function withTransaction(work) {
  await ensurePayoutManagementSchema();
  const conn = await new Promise((resolve, reject) => {
    db.getConnection((err, connection) => {
      if (err) reject(err);
      else resolve(connection);
    });
  });

  try {
    await new Promise((resolve, reject) => {
      conn.beginTransaction((err) => (err ? reject(err) : resolve()));
    });
    const result = await work(conn);
    await new Promise((resolve, reject) => {
      conn.commit((err) => (err ? reject(err) : resolve()));
    });
    return result;
  } catch (err) {
    try {
      await new Promise((resolve) => conn.rollback(() => resolve()));
    } catch (_rollbackErr) {}
    throw err;
  } finally {
    conn.release();
  }
}

async function resolveActorUserId(conn, reqUser) {
  const candidateId = Number(reqUser?.id || 0);
  if (!Number.isInteger(candidateId) || candidateId <= 0) return null;
  const rows = await queryConn(conn, `SELECT id FROM users WHERE id = ? LIMIT 1`, [candidateId]);
  return rows.length > 0 ? candidateId : null;
}

/**
 * Concurrency-safe sequence generator using row locks inside the active transaction.
 */
async function generateSequence(conn, seqKey, prefix, padLen = 4) {
  await queryConn(
    conn,
    `INSERT INTO payout_voucher_sequences (seq_key, last_number) VALUES (?, 0)
     ON DUPLICATE KEY UPDATE seq_key = seq_key`,
    [seqKey]
  );
  const rows = await queryConn(
    conn,
    `SELECT last_number FROM payout_voucher_sequences WHERE seq_key = ? FOR UPDATE`,
    [seqKey]
  );
  const nextNumber = Number(rows[0]?.last_number || 0) + 1;
  await queryConn(
    conn,
    `UPDATE payout_voucher_sequences SET last_number = ? WHERE seq_key = ?`,
    [nextNumber, seqKey]
  );
  return `${prefix}-${String(nextNumber).padStart(padLen, "0")}`;
}

function getCompanyHeaderConfig() {
  return {
    companyName: process.env.LENTFIN_COMPANY_NAME || "LENTFIN FINANCIAL SERVICES",
    companyTagline: "Proforma Payout & Commission Voucher",
    companyAddress:
      process.env.LENTFIN_COMPANY_ADDRESS ||
      "Corporate Finance Desk, Financial Operations Division",
    companyPhone: process.env.LENTFIN_COMPANY_PHONE || "+91 00000 00000",
    companyEmail: process.env.LENTFIN_COMPANY_EMAIL || "finance@lentfin.com",
    companyGstin: process.env.LENTFIN_COMPANY_GSTIN || "Available on Request",
  };
}

function formatBankDetailsSnapshot(partner, showFull) {
  if (!partner || (!partner.account_number && !partner.bank_name)) return null;
  const accRaw = String(partner.account_number || "").trim();
  const maskedAcc = accRaw
    ? showFull
      ? accRaw
      : `${"X".repeat(Math.max(4, accRaw.length - 4))}${accRaw.slice(-4)}`
    : "N/A";
  return `${partner.bank_name || "Bank"} | A/C: ${maskedAcc} | IFSC: ${
    partner.ifsc_code || "N/A"
  }`;
}

/**
 * Fetches full settlement + partner breakdown from existing database tables.
 * Respects paid/settled rules strictly:
 * - Case status must be ACCEPTED / APPROVED / VERIFIED
 * - Corporate inflow must be settled (corporate_payment_status = 'RECEIVED' OR received >= expected > 0)
 * - is_dsa_payout_released alone NEVER makes an unsettled case eligible
 */
async function fetchSettlementDetails(conn, settlementId, lockRow = false) {
  const lockClause = lockRow ? "FOR UPDATE" : "";
  const sql = `
    SELECT
      lcp.id AS settlement_id,
      lcp.case_id,
      lcp.payment_option,
      lcp.payment_percentage,
      lcp.loan_amount,
      lcp.payment_amount,
      lcp.sub_dsa_id AS payment_sub_dsa_id,
      lcp.sub_dsa_percentage,
      lcp.sub_dsa_amount,
      lcp.dsa_override_percentage,
      lcp.dsa_override_amount,
      lcp.sub_dsa_payout_status,
      lcp.corporate_rate,
      lcp.corporate_amount,
      lcp.corporate_received_amount,
      lcp.admin_profit,
      lcp.corporate_payment_status,
      lcp.corporate_received_at,
      lcp.is_dsa_payout_released,
      lc.case_number,
      lc.customer_name,
      lc.mobile_number AS customer_mobile,
      lc.sanction_amount,
      lc.payout_percentage AS case_payout_percentage,
      lc.calculated_commission,
      lc.status AS case_status,
      lc.is_car_loan,
      lc.dsa_id,
      lc.sub_dsa_id AS case_sub_dsa_id,
      lc.company_id,
      lc.bank_id,
      lc.product_id,
      c.company_name,
      c.company_code,
      b.bank_name,
      p.product_name,
      COALESCE(lcd.disbursement_amount, lcp.loan_amount, lc.sanction_amount, 0) AS disbursed_amount,
      lcd.disbursement_date,
      dsa.dsa_code,
      dsa.name AS dsa_name,
      dsa.firm_name AS dsa_firm_name,
      dsa.email AS dsa_email,
      dsa.mobile AS dsa_mobile,
      dsa.pan_number AS dsa_pan,
      dsa.gst_number AS dsa_gst,
      dsa.account_holder_name AS dsa_account_holder,
      dsa.account_number AS dsa_account_number,
      dsa.ifsc_code AS dsa_ifsc_code,
      dsa.bank_name AS dsa_bank_name,
      dsa.branch_name AS dsa_branch_name,
      sub_dsa.id AS resolved_sub_dsa_id,
      sub_dsa.dsa_code AS sub_dsa_code,
      sub_dsa.name AS sub_dsa_name,
      sub_dsa.firm_name AS sub_dsa_firm_name,
      sub_dsa.email AS sub_dsa_email,
      sub_dsa.mobile AS sub_dsa_mobile,
      sub_dsa.pan_number AS sub_dsa_pan,
      sub_dsa.gst_number AS sub_dsa_gst,
      sub_dsa.account_holder_name AS sub_dsa_account_holder,
      sub_dsa.account_number AS sub_dsa_account_number,
      sub_dsa.ifsc_code AS sub_dsa_ifsc_code,
      sub_dsa.bank_name AS sub_dsa_bank_name,
      sub_dsa.branch_name AS sub_dsa_branch_name
    FROM loan_case_payments lcp
    INNER JOIN loan_cases lc ON lcp.case_id = lc.id
    LEFT JOIN loan_case_disbursements lcd ON lcd.case_id = lc.id
    INNER JOIN dsa_users dsa ON lc.dsa_id = dsa.id
    LEFT JOIN dsa_users sub_dsa ON COALESCE(lcp.sub_dsa_id, lc.sub_dsa_id) = sub_dsa.id
    LEFT JOIN companies c ON lc.company_id = c.id
    LEFT JOIN banks b ON lc.bank_id = b.id
    LEFT JOIN products p ON lc.product_id = p.id
    WHERE lcp.id = ?
    LIMIT 1
    ${lockClause}
  `;
  const rows = conn
    ? await queryConn(conn, sql, [settlementId])
    : await queryPool(sql, [settlementId]);

  if (rows.length === 0) return null;
  const row = rows[0];

  const caseStatusUpper = String(row.case_status || "").trim().toUpperCase();
  const inflowStatusUpper = String(row.corporate_payment_status || "").trim().toUpperCase();
  const expectedInflow = roundMoney(row.corporate_amount);
  const receivedInflow = roundMoney(row.corporate_received_amount);

  const isCaseApproved = ["ACCEPTED", "APPROVED", "VERIFIED"].includes(caseStatusUpper);
  const isInflowSettled =
    inflowStatusUpper === "RECEIVED" ||
    (expectedInflow > 0 && toPaise(receivedInflow) >= toPaise(expectedInflow));

  const hasSubDsa = Boolean(row.resolved_sub_dsa_id);
  const subDsaPayable = hasSubDsa ? roundMoney(row.sub_dsa_amount || 0) : 0;
  const subDsaPct = hasSubDsa ? Number(row.sub_dsa_percentage || 0) : 0;

  const rawTotalOutflow = roundMoney(row.payment_amount ?? row.calculated_commission ?? 0);
  const dsaPayable = hasSubDsa
    ? roundMoney(
        row.dsa_override_amount !== null && row.dsa_override_amount !== undefined
          ? row.dsa_override_amount
          : Math.max(0, fromPaise(toPaise(rawTotalOutflow) - toPaise(subDsaPayable)))
      )
    : rawTotalOutflow;

  const dsaPct = hasSubDsa
    ? Number(row.dsa_override_percentage ?? Math.max(0, Number(row.payment_percentage || 0) - subDsaPct))
    : Number(row.payment_percentage ?? row.case_payout_percentage ?? 0);

  return {
    ...row,
    isCaseApproved,
    isInflowSettled,
    isEligibleForPayout: isCaseApproved && isInflowSettled,
    hasSubDsa,
    dsaPayableAmount: dsaPayable,
    dsaApplicablePct: Number(dsaPct.toFixed(2)),
    subDsaPayableAmount: subDsaPayable,
    subDsaApplicablePct: Number(subDsaPct.toFixed(2)),
    totalOutflow: rawTotalOutflow,
    disbursedAmount: roundMoney(row.disbursed_amount),
    inflowExpected: expectedInflow,
    inflowReceived: receivedInflow,
    netProfit: roundMoney(row.admin_profit ?? fromPaise(toPaise(expectedInflow) - toPaise(rawTotalOutflow))),
    loanTypeLabel: row.is_car_loan
      ? `${row.product_name || "Car Loan"} (Car Loan)`
      : row.product_name || "Loan",
  };
}

/**
 * Inserts a structured payout audit entry + mirrors to system audit_logs.
 */
async function recordPayoutAudit(
  conn,
  {
    req,
    payoutType,
    payoutId,
    paymentEntryId = null,
    action,
    oldValues = null,
    newValues = null,
    reason = null,
    summary,
    entityName,
    actorId,
  }
) {
  const actorName = req.user?.name || req.user?.email || "Admin";
  const actorRole = req.user?.role || "admin";

  await queryConn(
    conn,
    `INSERT INTO payout_audit_logs
      (payout_type, payout_id, payment_entry_id, action, old_values, new_values, reason, performed_by, performed_by_name, performed_by_role)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      payoutType,
      payoutId,
      paymentEntryId,
      action,
      oldValues ? JSON.stringify(oldValues) : null,
      newValues ? JSON.stringify(newValues) : null,
      reason,
      actorId,
      actorName,
      actorRole,
    ]
  );

  // Mirror non-destructively into existing audit_logs
  logAuditAction({
    req,
    actorId: actorId || req.user?.id,
    actorName,
    actorRole,
    actionType: action,
    module: "PAYOUT_MANAGEMENT",
    entityId: `${payoutType}-${payoutId}`,
    entityName: entityName || `${payoutType} Payout #${payoutId}`,
    summary: summary || `${action} on ${payoutType} payout #${payoutId}`,
    details: reason || undefined,
    previousValue: oldValues,
    newValue: newValues,
  });
}

/**
 * Transactionally recalculates total_paid_amount, remaining_amount, payment_status,
 * and latest_payment_date directly from COMPLETED entries in payout_payment_entries.
 */
async function recalculatePayoutFromEntries(conn, payoutType, payoutId) {
  const table = payoutType === "SUB_DSA" ? "sub_dsa_payouts" : "dsa_payouts";

  const [payout] = await queryConn(
    conn,
    `SELECT * FROM ${table} WHERE id = ? FOR UPDATE`,
    [payoutId]
  );
  if (!payout) {
    const err = new Error("Payout record not found.");
    err.statusCode = 404;
    throw err;
  }

  const [agg] = await queryConn(
    conn,
    `SELECT
       COALESCE(SUM(amount), 0) AS total_paid,
       MAX(payment_date) AS latest_date
     FROM payout_payment_entries
     WHERE payout_type = ? AND payout_id = ? AND entry_status = 'COMPLETED'
     FOR UPDATE`,
    [payoutType, payoutId]
  );

  const totalPaise = toPaise(payout.total_payout_amount);
  const paidPaise = toPaise(agg?.total_paid || 0);
  const remainingPaise = Math.max(0, totalPaise - paidPaise);
  const nextStatus = computeStatusFromPaise(totalPaise, paidPaise);
  const latestDate = agg?.latest_date || null;

  await queryConn(
    conn,
    `UPDATE ${table}
     SET total_paid_amount = ?, remaining_amount = ?, payment_status = ?, latest_payment_date = ?
     WHERE id = ?`,
    [fromPaise(paidPaise), fromPaise(remainingPaise), nextStatus, latestDate, payoutId]
  );

  return {
    totalPayoutAmount: fromPaise(totalPaise),
    totalPaidAmount: fromPaise(paidPaise),
    remainingAmount: fromPaise(remainingPaise),
    paymentStatus: nextStatus,
    latestPaymentDate: latestDate,
    previousRow: payout,
  };
}

/**
 * Adds a payment entry inside an active transaction, enforcing decimal accuracy,
 * overpayment guard, duplicate transaction_id/reference checks, and audit trail.
 */
async function addPaymentEntryInTx(conn, { req, payoutType, payoutId, payload, file, actorId }) {
  const table = payoutType === "SUB_DSA" ? "sub_dsa_payouts" : "dsa_payouts";
  const [payout] = await queryConn(
    conn,
    `SELECT * FROM ${table} WHERE id = ? FOR UPDATE`,
    [payoutId]
  );
  if (!payout) {
    const err = new Error("Payout record not found.");
    err.statusCode = 404;
    throw err;
  }

  const amountPaise = toPaise(payload.amount);
  if (amountPaise <= 0) {
    const err = new Error("Payment amount must be greater than zero.");
    err.statusCode = 400;
    throw err;
  }

  const paymentDate = String(payload.paymentDate || "").trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(paymentDate)) {
    const err = new Error("Valid payment date (YYYY-MM-DD) is required.");
    err.statusCode = 400;
    throw err;
  }

  const paymentMode = String(payload.paymentMode || "").trim();
  if (!ALLOWED_PAYMENT_MODES.includes(paymentMode)) {
    const err = new Error(
      `Invalid payment mode. Allowed modes: ${ALLOWED_PAYMENT_MODES.join(", ")}`
    );
    err.statusCode = 400;
    throw err;
  }

  const transactionId = payload.transactionId ? String(payload.transactionId).trim() : null;

  // Sum existing COMPLETED tranches transactionally (FOR UPDATE avoids stale REPEATABLE READ snapshots)
  const [agg] = await queryConn(
    conn,
    `SELECT COALESCE(SUM(amount), 0) AS current_paid
     FROM payout_payment_entries
     WHERE payout_type = ? AND payout_id = ? AND entry_status = 'COMPLETED'
     FOR UPDATE`,
    [payoutType, payoutId]
  );
  const currentPaidPaise = toPaise(agg?.current_paid || 0);
  const totalPayoutPaise = toPaise(payout.total_payout_amount);
  const projectedPaidPaise = currentPaidPaise + amountPaise;

  const allowOverpayment =
    payload.allowOverpaymentAdjustment === true ||
    String(payload.allowOverpaymentAdjustment).toLowerCase() === "true";
  const adjustmentNote = String(payload.adjustmentNote || "").trim();

  if (projectedPaidPaise > totalPayoutPaise) {
    if (!allowOverpayment) {
      const remaining = fromPaise(Math.max(0, totalPayoutPaise - currentPaidPaise));
      const err = new Error(
        `Overpayment blocked: payment exceeds remaining balance (Rs.${remaining.toFixed(
          2
        )}). Authorized adjustment approval is required.`
      );
      err.statusCode = 400;
      throw err;
    }
    if (!req.payoutPermissions?.has("APPROVE_OVERPAYMENT_ADJUSTMENT")) {
      const err = new Error(
        "You do not have permission (APPROVE_OVERPAYMENT_ADJUSTMENT) to approve an overpayment adjustment."
      );
      err.statusCode = 403;
      throw err;
    }
    if (!adjustmentNote) {
      const err = new Error("An adjustment reason is required when approving an overpayment.");
      err.statusCode = 400;
      throw err;
    }
  }

  // Duplicate transaction ID / payment reference protection
  if (transactionId) {
    const [dupTx] = await queryConn(
      conn,
      `SELECT id, receipt_number FROM payout_payment_entries
       WHERE payout_type = ? AND payout_id = ? AND transaction_id = ? AND entry_status = 'COMPLETED'
       LIMIT 1`,
      [payoutType, payoutId, transactionId]
    );
    if (dupTx) {
      const err = new Error(
        `Duplicate Transaction ID / UTR '${transactionId}' already recorded on receipt ${dupTx.receipt_number}.`
      );
      err.statusCode = 409;
      throw err;
    }
  }

  const year = new Date().getFullYear();
  const receiptNumber = await generateSequence(
    conn,
    `RCP-${payoutType}-${year}`,
    `RCP-${payoutType === "SUB_DSA" ? "SUB" : "DSA"}-${year}`,
    5
  );

  const paymentReference = String(payload.paymentReference || "").trim() || receiptNumber;
  const [dupRef] = await queryConn(
    conn,
    `SELECT id FROM payout_payment_entries
     WHERE payout_type = ? AND payout_id = ? AND payment_reference = ?
     LIMIT 1`,
    [payoutType, payoutId, paymentReference]
  );
  if (dupRef) {
    const err = new Error(`Duplicate payment reference '${paymentReference}' already exists.`);
    err.statusCode = 409;
    throw err;
  }

  // Upload optional payment proof to Cloudinary
  let proofUrl = null;
  let proofPublicId = null;
  if (file) {
    const uploaded = await uploadToCloudinary(file, "lentfin/payout-proofs");
    proofUrl = uploaded?.secure_url || null;
    proofPublicId = uploaded?.public_id || null;
  }

  // Capture bank account snapshot respecting permission visibility
  const partnerId = payoutType === "SUB_DSA" ? payout.sub_dsa_partner_id : payout.dsa_partner_id;
  const [partnerRow] = await queryConn(
    conn,
    `SELECT bank_name, account_number, ifsc_code FROM dsa_users WHERE id = ? LIMIT 1`,
    [partnerId]
  );
  const canViewBank = req.payoutPermissions?.has("VIEW_PARTNER_BANK_DETAILS");
  const accountSnapshot =
    String(payload.accountDetails || "").trim() ||
    formatBankDetailsSnapshot(partnerRow, Boolean(canViewBank));

  const insertResult = await queryConn(
    conn,
    `INSERT INTO payout_payment_entries
      (payout_type, payout_id, receipt_number, payment_reference, payment_date, payment_mode,
       transaction_id, bank_name, account_details_snapshot, amount, is_overpayment_adjustment,
       adjustment_note, remarks, payment_proof_url, payment_proof_public_id, entry_status, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'COMPLETED', ?)`,
    [
      payoutType,
      payoutId,
      receiptNumber,
      paymentReference,
      paymentDate,
      paymentMode,
      transactionId,
      payload.bankName ? String(payload.bankName).trim() : partnerRow?.bank_name || null,
      accountSnapshot,
      fromPaise(amountPaise),
      projectedPaidPaise > totalPayoutPaise && allowOverpayment ? 1 : 0,
      projectedPaidPaise > totalPayoutPaise && allowOverpayment ? adjustmentNote : null,
      payload.remarks ? String(payload.remarks).trim() : null,
      proofUrl,
      proofPublicId,
      actorId,
    ]
  );

  if (projectedPaidPaise > totalPayoutPaise && allowOverpayment) {
    await queryConn(
      conn,
      `UPDATE ${table} SET is_adjustment_approved = 1, adjustment_reason = ? WHERE id = ?`,
      [adjustmentNote, payoutId]
    );
  }

  const updatedTotals = await recalculatePayoutFromEntries(conn, payoutType, payoutId);

  const [createdEntry] = await queryConn(
    conn,
    `SELECT * FROM payout_payment_entries WHERE id = ? LIMIT 1`,
    [insertResult.insertId]
  );

  await recordPayoutAudit(conn, {
    req,
    payoutType,
    payoutId,
    paymentEntryId: insertResult.insertId,
    action:
      projectedPaidPaise > totalPayoutPaise && allowOverpayment
        ? "OVERPAYMENT_ADJUSTMENT"
        : "ADD_PAYMENT_ENTRY",
    oldValues: {
      total_paid_amount: Number(payout.total_paid_amount),
      remaining_amount: Number(payout.remaining_amount),
      payment_status: payout.payment_status,
    },
    newValues: {
      entry_id: insertResult.insertId,
      receipt_number: receiptNumber,
      amount: fromPaise(amountPaise),
      payment_mode: paymentMode,
      transaction_id: transactionId,
      total_paid_amount: updatedTotals.totalPaidAmount,
      remaining_amount: updatedTotals.remainingAmount,
      payment_status: updatedTotals.paymentStatus,
    },
    reason: adjustmentNote || payload.remarks || null,
    summary: `Added ${paymentMode} payment Rs.${fromPaise(amountPaise)} (${receiptNumber}) to ${payout.voucher_number}`,
    entityName: payout.voucher_number,
    actorId,
  });

  return { entry: createdEntry, updatedTotals, voucherNumber: payout.voucher_number };
}

/**
 * Creates a single DSA or Sub-DSA payout inside an active transaction.
 */
async function createSinglePayoutInTx(conn, { req, payoutType, settlementId, payload, file, actorId }) {
  const settlement = await fetchSettlementDetails(conn, settlementId, true);
  if (!settlement) {
    const err = new Error(`Settlement #${settlementId} was not found.`);
    err.statusCode = 404;
    throw err;
  }

  if (!settlement.isCaseApproved) {
    const err = new Error(
      `Settlement ${settlement.case_number} is not approved for payout yet (case status: ${settlement.case_status}).`
    );
    err.statusCode = 400;
    throw err;
  }

  const isSubDsa = payoutType === "SUB_DSA";
  if (isSubDsa && !settlement.hasSubDsa) {
    const err = new Error(`Settlement ${settlement.case_number} does not have a Sub-DSA partner.`);
    err.statusCode = 400;
    throw err;
  }

  const payableAmount = isSubDsa ? settlement.subDsaPayableAmount : settlement.dsaPayableAmount;
  const commissionPct = isSubDsa ? settlement.subDsaApplicablePct : settlement.dsaApplicablePct;

  if (toPaise(payableAmount) <= 0) {
    const err = new Error(
      `No payable ${isSubDsa ? "Sub-DSA" : "DSA"} commission exists on ${settlement.case_number} (payable amount is Rs.0.00).`
    );
    err.statusCode = 400;
    throw err;
  }

  const table = isSubDsa ? "sub_dsa_payouts" : "dsa_payouts";
  const partnerId = isSubDsa ? settlement.resolved_sub_dsa_id : settlement.dsa_id;

  // Duplicate payout prevention
  const [existing] = await queryConn(
    conn,
    `SELECT id, voucher_number FROM ${table} WHERE settlement_id = ? LIMIT 1`,
    [settlement.settlement_id]
  );
  if (existing) {
    const err = new Error(
      `A ${isSubDsa ? "Sub-DSA" : "DSA"} payout record (${existing.voucher_number}) already exists for ${settlement.case_number}.`
    );
    err.statusCode = 409;
    throw err;
  }

  const year = new Date().getFullYear();
  const voucherNumber = await generateSequence(
    conn,
    `${isSubDsa ? "SUB" : "DSA"}-${year}`,
    `VCH-${isSubDsa ? "SUB" : "DSA"}-${year}`,
    4
  );

  const remarks = payload.remarks ? String(payload.remarks).trim() : null;
  let payoutId;

  if (isSubDsa) {
    const ins = await queryConn(
      conn,
      `INSERT INTO sub_dsa_payouts
        (case_id, settlement_id, voucher_number, dsa_partner_id, sub_dsa_partner_id,
         commission_percentage, total_payout_amount, total_paid_amount, remaining_amount,
         payment_status, remarks, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0.00, ?, 'Pending', ?, ?)`,
      [
        settlement.case_id,
        settlement.settlement_id,
        voucherNumber,
        settlement.dsa_id,
        partnerId,
        commissionPct,
        payableAmount,
        payableAmount,
        remarks,
        actorId,
      ]
    );
    payoutId = ins.insertId;
  } else {
    const ins = await queryConn(
      conn,
      `INSERT INTO dsa_payouts
        (case_id, settlement_id, voucher_number, dsa_partner_id,
         commission_percentage, total_payout_amount, total_paid_amount, remaining_amount,
         payment_status, remarks, created_by)
       VALUES (?, ?, ?, ?, ?, ?, 0.00, ?, 'Pending', ?, ?)`,
      [
        settlement.case_id,
        settlement.settlement_id,
        voucherNumber,
        partnerId,
        commissionPct,
        payableAmount,
        payableAmount,
        remarks,
        actorId,
      ]
    );
    payoutId = ins.insertId;
  }

  await recordPayoutAudit(conn, {
    req,
    payoutType,
    payoutId,
    action: "CREATE_PAYOUT",
    oldValues: null,
    newValues: {
      voucher_number: voucherNumber,
      case_number: settlement.case_number,
      total_payout_amount: payableAmount,
      commission_percentage: commissionPct,
      payment_status: "Pending",
    },
    reason: remarks,
    summary: `Created ${payoutType} payout voucher ${voucherNumber} for ${settlement.case_number} (Rs.${payableAmount})`,
    entityName: voucherNumber,
    actorId,
  });

  // Optionally record an initial tranche entry on creation if payment amount > 0
  let initialEntryResult = null;
  if (toPaise(payload.amount) > 0) {
    if (!req.payoutPermissions?.has("ADD_PAYMENT_ENTRY")) {
      const err = new Error("Missing ADD_PAYMENT_ENTRY permission to record initial payment.");
      err.statusCode = 403;
      throw err;
    }
    initialEntryResult = await addPaymentEntryInTx(conn, {
      req,
      payoutType,
      payoutId,
      payload,
      file,
      actorId,
    });
  }

  const [finalRow] = await queryConn(
    conn,
    `SELECT * FROM ${table} WHERE id = ? LIMIT 1`,
    [payoutId]
  );

  return {
    payout: finalRow,
    payoutType,
    voucherNumber,
    initialEntry: initialEntryResult?.entry || null,
  };
}

/**
 * Fetches full hydrated payout detail + entries + audit logs + Proforma header metadata.
 */
async function fetchFullPayoutDetail(payoutType, payoutId, reqPermissions) {
  const canViewDsa = reqPermissions.has("VIEW_DSA_PAYOUTS");
  const canViewSubDsa = reqPermissions.has("VIEW_SUB_DSA_PAYOUTS");
  if (payoutType === "DSA" && !canViewDsa) {
    const err = new Error("Missing VIEW_DSA_PAYOUTS permission.");
    err.statusCode = 403;
    throw err;
  }
  if (payoutType === "SUB_DSA" && !canViewSubDsa) {
    const err = new Error("Missing VIEW_SUB_DSA_PAYOUTS permission.");
    err.statusCode = 403;
    throw err;
  }

  const isSub = payoutType === "SUB_DSA";
  const table = isSub ? "sub_dsa_payouts" : "dsa_payouts";
  const sql = isSub
    ? `
      SELECT
        sp.*,
        'SUB_DSA' AS payout_type,
        lc.case_number, lc.customer_name, lc.mobile_number AS customer_mobile,
        lc.sanction_amount, lc.status AS case_status, lc.is_car_loan,
        lcp.payment_option, lcp.corporate_amount, lcp.corporate_received_amount,
        lcp.corporate_payment_status, lcp.admin_profit,
        COALESCE(lcd.disbursement_amount, lcp.loan_amount, lc.sanction_amount, 0) AS disbursed_amount,
        lcd.disbursement_date,
        c.id AS company_id, c.company_name, c.company_code,
        b.bank_name, p.product_name,
        dsa.dsa_code AS main_dsa_code, dsa.name AS main_dsa_name, dsa.firm_name AS main_dsa_firm_name,
        dsa.email AS main_dsa_email, dsa.mobile AS main_dsa_mobile,
        sub.dsa_code AS sub_dsa_code, sub.name AS sub_dsa_name, sub.firm_name AS sub_dsa_firm_name,
        sub.email AS sub_dsa_email, sub.mobile AS sub_dsa_mobile,
        sub.pan_number AS partner_pan, sub.gst_number AS partner_gst,
        sub.account_holder_name AS partner_account_holder,
        sub.account_number AS partner_account_number,
        sub.ifsc_code AS partner_ifsc_code,
        sub.bank_name AS partner_bank_name,
        sub.branch_name AS partner_branch_name,
        cu.name AS created_by_name,
        au.name AS approved_by_name
      FROM ${table} sp
      INNER JOIN loan_cases lc ON sp.case_id = lc.id
      INNER JOIN loan_case_payments lcp ON sp.settlement_id = lcp.id
      LEFT JOIN loan_case_disbursements lcd ON lcd.case_id = lc.id
      LEFT JOIN companies c ON lc.company_id = c.id
      LEFT JOIN banks b ON lc.bank_id = b.id
      LEFT JOIN products p ON lc.product_id = p.id
      INNER JOIN dsa_users dsa ON sp.dsa_partner_id = dsa.id
      INNER JOIN dsa_users sub ON sp.sub_dsa_partner_id = sub.id
      LEFT JOIN users cu ON sp.created_by = cu.id
      LEFT JOIN users au ON sp.approved_by = au.id
      WHERE sp.id = ?
      LIMIT 1
    `
    : `
      SELECT
        dp.*,
        'DSA' AS payout_type,
        lc.case_number, lc.customer_name, lc.mobile_number AS customer_mobile,
        lc.sanction_amount, lc.status AS case_status, lc.is_car_loan,
        lcp.payment_option, lcp.corporate_amount, lcp.corporate_received_amount,
        lcp.corporate_payment_status, lcp.admin_profit,
        COALESCE(lcd.disbursement_amount, lcp.loan_amount, lc.sanction_amount, 0) AS disbursed_amount,
        lcd.disbursement_date,
        c.id AS company_id, c.company_name, c.company_code,
        b.bank_name, p.product_name,
        dsa.dsa_code AS main_dsa_code, dsa.name AS main_dsa_name, dsa.firm_name AS main_dsa_firm_name,
        dsa.email AS main_dsa_email, dsa.mobile AS main_dsa_mobile,
        dsa.pan_number AS partner_pan, dsa.gst_number AS partner_gst,
        dsa.account_holder_name AS partner_account_holder,
        dsa.account_number AS partner_account_number,
        dsa.ifsc_code AS partner_ifsc_code,
        dsa.bank_name AS partner_bank_name,
        dsa.branch_name AS partner_branch_name,
        NULL AS sub_dsa_code, NULL AS sub_dsa_name, NULL AS sub_dsa_firm_name,
        cu.name AS created_by_name,
        au.name AS approved_by_name
      FROM ${table} dp
      INNER JOIN loan_cases lc ON dp.case_id = lc.id
      INNER JOIN loan_case_payments lcp ON dp.settlement_id = lcp.id
      LEFT JOIN loan_case_disbursements lcd ON lcd.case_id = lc.id
      LEFT JOIN companies c ON lc.company_id = c.id
      LEFT JOIN banks b ON lc.bank_id = b.id
      LEFT JOIN products p ON lc.product_id = p.id
      INNER JOIN dsa_users dsa ON dp.dsa_partner_id = dsa.id
      LEFT JOIN users cu ON dp.created_by = cu.id
      LEFT JOIN users au ON dp.approved_by = au.id
      WHERE dp.id = ?
      LIMIT 1
    `;

  const rows = await queryPool(sql, [payoutId]);
  if (rows.length === 0) return null;
  const row = rows[0];

  const canViewBank = reqPermissions.has("VIEW_PARTNER_BANK_DETAILS");
  const canViewHistory = reqPermissions.has("VIEW_PAYMENT_HISTORY");

  const entries = canViewHistory
    ? await queryPool(
        `SELECT e.*, cu.name AS created_by_name, ru.name AS reversed_by_name
         FROM payout_payment_entries e
         LEFT JOIN users cu ON e.created_by = cu.id
         LEFT JOIN users ru ON e.reversed_by = ru.id
         WHERE e.payout_type = ? AND e.payout_id = ?
         ORDER BY e.payment_date ASC, e.id ASC`,
        [payoutType, payoutId]
      )
    : [];

  const auditLogs = canViewHistory
    ? await queryPool(
        `SELECT * FROM payout_audit_logs
         WHERE payout_type = ? AND payout_id = ?
         ORDER BY created_at DESC, id DESC`,
        [payoutType, payoutId]
      )
    : [];

  const maskedAccount = row.partner_account_number
    ? canViewBank
      ? row.partner_account_number
      : `${"X".repeat(Math.max(4, String(row.partner_account_number).length - 4))}${String(
          row.partner_account_number
        ).slice(-4)}`
    : null;

  return {
    ...row,
    total_payout_amount: roundMoney(row.total_payout_amount),
    total_paid_amount: roundMoney(row.total_paid_amount),
    remaining_amount: roundMoney(row.remaining_amount),
    disbursed_amount: roundMoney(row.disbursed_amount),
    commission_percentage: Number(row.commission_percentage || 0),
    loan_type_label: row.is_car_loan
      ? `${row.product_name || "Car Loan"} (Car Loan)`
      : row.product_name || "Loan",
    partner_account_number: maskedAccount,
    partner_account_masked: !canViewBank,
    companyHeader: getCompanyHeaderConfig(),
    paymentEntries: entries.map((e) => ({
      ...e,
      amount: roundMoney(e.amount),
    })),
    auditLogs,
  };
}

/**
 * Resolves (payoutType, payoutId) safely when called via either /:type/:id or /:id?type=...
 */
async function resolveTargetPayout(req) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    const err = new Error("Invalid payout ID.");
    err.statusCode = 400;
    throw err;
  }

  const explicitType = normalizePayoutType(
    req.params.type || req.query.type || req.body?.payoutType
  );
  if (explicitType) return { payoutType: explicitType, payoutId: id };

  const [inDsa, inSub] = await Promise.all([
    queryPool(`SELECT id FROM dsa_payouts WHERE id = ? LIMIT 1`, [id]),
    queryPool(`SELECT id FROM sub_dsa_payouts WHERE id = ? LIMIT 1`, [id]),
  ]);

  if (inDsa.length > 0 && inSub.length > 0) {
    const err = new Error("Ambiguous payout ID exists in both DSA and Sub-DSA ledgers. Specify ?type=DSA or ?type=SUB_DSA.");
    err.statusCode = 400;
    throw err;
  }
  if (inDsa.length > 0) return { payoutType: "DSA", payoutId: id };
  if (inSub.length > 0) return { payoutType: "SUB_DSA", payoutId: id };

  const err = new Error("Payout record not found.");
  err.statusCode = 404;
  throw err;
}

/**
 * Builds unified UNION query WHERE clauses for listing and summary filtering.
 */
function buildUnifiedFilterSql(filters, reqPermissions) {
  const canViewDsa = reqPermissions.has("VIEW_DSA_PAYOUTS");
  const canViewSubDsa = reqPermissions.has("VIEW_SUB_DSA_PAYOUTS");

  const {
    tab = "all",
    payoutType = "ALL",
    paymentStatus = "ALL",
    search = "",
    caseNumber = "",
    customerName = "",
    dsaPartner = "",
    subDsaPartner = "",
    companyId = "ALL",
    datePreset = "all",
    fromDate = "",
    toDate = "",
  } = filters;

  const subQueries = [];
  const params = [];

  const wantsDsa =
    canViewDsa &&
    tab !== "sub_dsa" &&
    String(payoutType).toUpperCase() !== "SUB_DSA";
  const wantsSubDsa =
    canViewSubDsa &&
    tab !== "dsa" &&
    String(payoutType).toUpperCase() !== "DSA";

  if (wantsDsa) {
    subQueries.push(`
      SELECT
        dp.id,
        'DSA' AS payout_type,
        dp.case_id,
        dp.settlement_id,
        dp.voucher_number,
        dp.dsa_partner_id,
        NULL AS sub_dsa_partner_id,
        dp.commission_percentage,
        dp.total_payout_amount,
        dp.total_paid_amount,
        dp.remaining_amount,
        dp.payment_status,
        dp.latest_payment_date,
        dp.is_adjustment_approved,
        dp.created_at,
        dp.updated_at,
        lc.case_number,
        lc.customer_name,
        lc.company_id,
        c.company_name,
        b.bank_name,
        p.product_name,
        lc.is_car_loan,
        COALESCE(lcd.disbursement_amount, lcp.loan_amount, lc.sanction_amount, 0) AS disbursed_amount,
        dsa.dsa_code AS dsa_code,
        dsa.name AS dsa_name,
        NULL AS sub_dsa_code,
        NULL AS sub_dsa_name,
        (SELECT COUNT(*) FROM payout_payment_entries ppe WHERE ppe.payout_type = 'DSA' AND ppe.payout_id = dp.id AND ppe.entry_status = 'COMPLETED') AS entry_count
      FROM dsa_payouts dp
      INNER JOIN loan_cases lc ON dp.case_id = lc.id
      INNER JOIN loan_case_payments lcp ON dp.settlement_id = lcp.id
      LEFT JOIN loan_case_disbursements lcd ON lcd.case_id = lc.id
      LEFT JOIN companies c ON lc.company_id = c.id
      LEFT JOIN banks b ON lc.bank_id = b.id
      LEFT JOIN products p ON lc.product_id = p.id
      INNER JOIN dsa_users dsa ON dp.dsa_partner_id = dsa.id
    `);
  }

  if (wantsSubDsa) {
    subQueries.push(`
      SELECT
        sp.id,
        'SUB_DSA' AS payout_type,
        sp.case_id,
        sp.settlement_id,
        sp.voucher_number,
        sp.dsa_partner_id,
        sp.sub_dsa_partner_id,
        sp.commission_percentage,
        sp.total_payout_amount,
        sp.total_paid_amount,
        sp.remaining_amount,
        sp.payment_status,
        sp.latest_payment_date,
        sp.is_adjustment_approved,
        sp.created_at,
        sp.updated_at,
        lc.case_number,
        lc.customer_name,
        lc.company_id,
        c.company_name,
        b.bank_name,
        p.product_name,
        lc.is_car_loan,
        COALESCE(lcd.disbursement_amount, lcp.loan_amount, lc.sanction_amount, 0) AS disbursed_amount,
        dsa.dsa_code AS dsa_code,
        dsa.name AS dsa_name,
        sub.dsa_code AS sub_dsa_code,
        sub.name AS sub_dsa_name,
        (SELECT COUNT(*) FROM payout_payment_entries ppe WHERE ppe.payout_type = 'SUB_DSA' AND ppe.payout_id = sp.id AND ppe.entry_status = 'COMPLETED') AS entry_count
      FROM sub_dsa_payouts sp
      INNER JOIN loan_cases lc ON sp.case_id = lc.id
      INNER JOIN loan_case_payments lcp ON sp.settlement_id = lcp.id
      LEFT JOIN loan_case_disbursements lcd ON lcd.case_id = lc.id
      LEFT JOIN companies c ON lc.company_id = c.id
      LEFT JOIN banks b ON lc.bank_id = b.id
      LEFT JOIN products p ON lc.product_id = p.id
      INNER JOIN dsa_users dsa ON sp.dsa_partner_id = dsa.id
      INNER JOIN dsa_users sub ON sp.sub_dsa_partner_id = sub.id
    `);
  }

  if (subQueries.length === 0) {
    return { baseSql: null, whereSql: "1=0", params: [] };
  }

  const baseSql = `(${subQueries.join(" UNION ALL ")}) AS u`;
  const where = ["1=1"];

  if (tab === "pending") {
    where.push("u.payment_status IN ('Pending', 'Partially Paid')");
  } else if (tab === "completed") {
    where.push("u.payment_status = 'Fully Paid'");
  }

  if (paymentStatus && paymentStatus !== "ALL") {
    where.push("u.payment_status = ?");
    params.push(paymentStatus);
  }

  if (companyId && companyId !== "ALL") {
    where.push("u.company_id = ?");
    params.push(Number(companyId));
  }

  if (search && search.trim()) {
    const q = `%${search.trim()}%`;
    where.push(
      "(u.case_number LIKE ? OR u.voucher_number LIKE ? OR u.customer_name LIKE ? OR u.dsa_name LIKE ? OR COALESCE(u.sub_dsa_name, '') LIKE ? OR COALESCE(u.company_name, '') LIKE ?)"
    );
    params.push(q, q, q, q, q, q);
  }

  if (caseNumber && caseNumber.trim()) {
    where.push("u.case_number LIKE ?");
    params.push(`%${caseNumber.trim()}%`);
  }

  if (customerName && customerName.trim()) {
    where.push("u.customer_name LIKE ?");
    params.push(`%${customerName.trim()}%`);
  }

  if (dsaPartner && dsaPartner.trim()) {
    where.push("(u.dsa_name LIKE ? OR u.dsa_code LIKE ?)");
    const q = `%${dsaPartner.trim()}%`;
    params.push(q, q);
  }

  if (subDsaPartner && subDsaPartner.trim()) {
    where.push("(COALESCE(u.sub_dsa_name, '') LIKE ? OR COALESCE(u.sub_dsa_code, '') LIKE ?)");
    const q = `%${subDsaPartner.trim()}%`;
    params.push(q, q);
  }

  // Date preset / range based on payment date (or created_at if pending)
  const effectiveDateExpr = "COALESCE(u.latest_payment_date, DATE(u.created_at))";
  if (datePreset === "this_month") {
    where.push(`DATE_FORMAT(${effectiveDateExpr}, '%Y-%m') = DATE_FORMAT(CURDATE(), '%Y-%m')`);
  } else if (datePreset === "last_30_days") {
    where.push(`${effectiveDateExpr} >= DATE_SUB(CURDATE(), INTERVAL 30 DAY)`);
  } else if (fromDate && toDate) {
    where.push(`${effectiveDateExpr} BETWEEN ? AND ?`);
    params.push(fromDate, toDate);
  } else if (fromDate) {
    where.push(`${effectiveDateExpr} >= ?`);
    params.push(fromDate);
  } else if (toDate) {
    where.push(`${effectiveDateExpr} <= ?`);
    params.push(toDate);
  }

  return { baseSql, whereSql: where.join(" AND "), params };
}

// ======================================================
// 1. CURRENT USER PAYOUT PERMISSIONS
// ======================================================
router.get("/permissions", requirePayoutPermission(), async (req, res) => {
  return res.status(200).json({
    status: true,
    permissions: Array.from(req.payoutPermissions || []),
  });
});

// ======================================================
// 1B. CASE-LEVEL PAYOUT STATUS MAP (FOR SETTLEMENTS TABLE)
// ======================================================
router.get(
  "/case-statuses",
  requirePayoutPermission(["VIEW_DSA_PAYOUTS", "VIEW_SUB_DSA_PAYOUTS"]),
  async (_req, res) => {
    try {
      await ensurePayoutManagementSchema();
      const [dsaRows, subRows] = await Promise.all([
        queryPool(
          `SELECT case_id, id, voucher_number, total_payout_amount, total_paid_amount, remaining_amount, payment_status FROM dsa_payouts`
        ),
        queryPool(
          `SELECT case_id, id, voucher_number, total_payout_amount, total_paid_amount, remaining_amount, payment_status FROM sub_dsa_payouts`
        ),
      ]);

      const byCase = {};
      for (const r of dsaRows) {
        if (!byCase[r.case_id]) byCase[r.case_id] = {};
        byCase[r.case_id].dsa = {
          id: r.id,
          voucherNumber: r.voucher_number,
          totalAmount: roundMoney(r.total_payout_amount),
          paidAmount: roundMoney(r.total_paid_amount),
          remainingAmount: roundMoney(r.remaining_amount),
          paymentStatus: r.payment_status,
        };
      }
      for (const r of subRows) {
        if (!byCase[r.case_id]) byCase[r.case_id] = {};
        byCase[r.case_id].subDsa = {
          id: r.id,
          voucherNumber: r.voucher_number,
          totalAmount: roundMoney(r.total_payout_amount),
          paidAmount: roundMoney(r.total_paid_amount),
          remainingAmount: roundMoney(r.remaining_amount),
          paymentStatus: r.payment_status,
        };
      }

      return res.status(200).json({ status: true, data: byCase });
    } catch (err) {
      console.error("GET /api/payouts/case-statuses error:", err);
      return res.status(500).json({ status: false, message: "Failed to load case payout statuses." });
    }
  }
);

// ======================================================
// 1C. CASE PAYOUT POPUP WORKSPACE (DSA + SUB-DSA IF AVAILABLE)
// ======================================================
router.get(
  "/by-case/:caseId",
  requirePayoutPermission(["VIEW_DSA_PAYOUTS", "VIEW_SUB_DSA_PAYOUTS"]),
  async (req, res) => {
    try {
      await ensurePayoutManagementSchema();
      const caseId = Number(req.params.caseId);
      if (!Number.isInteger(caseId) || caseId <= 0) {
        return res.status(400).json({ status: false, message: "Invalid caseId." });
      }

      const [paymentRow] = await queryPool(
        `SELECT id FROM loan_case_payments WHERE case_id = ? LIMIT 1`,
        [caseId]
      );
      if (!paymentRow) {
        return res.status(404).json({
          status: false,
          message: "No payment/settlement configuration found for this loan case yet.",
        });
      }

      const settlement = await fetchSettlementDetails(null, paymentRow.id, false);
      if (!settlement) {
        return res.status(404).json({ status: false, message: "Settlement record not found." });
      }

      const [dsaRow] = await queryPool(
        `SELECT id FROM dsa_payouts WHERE case_id = ? LIMIT 1`,
        [caseId]
      );
      const [subDsaRow] = await queryPool(
        `SELECT id FROM sub_dsa_payouts WHERE case_id = ? LIMIT 1`,
        [caseId]
      );

      const canViewDsa = req.payoutPermissions.has("VIEW_DSA_PAYOUTS");
      const canViewSubDsa = req.payoutPermissions.has("VIEW_SUB_DSA_PAYOUTS");

      const dsaPayout =
        canViewDsa && dsaRow
          ? await fetchFullPayoutDetail("DSA", dsaRow.id, req.payoutPermissions)
          : null;
      const subDsaPayout =
        canViewSubDsa && subDsaRow
          ? await fetchFullPayoutDetail("SUB_DSA", subDsaRow.id, req.payoutPermissions)
          : null;

      return res.status(200).json({
        status: true,
        permissions: Array.from(req.payoutPermissions || []),
        settlement: {
          settlementId: settlement.settlement_id,
          caseId: settlement.case_id,
          caseNumber: settlement.case_number,
          customerName: settlement.customer_name,
          customerMobile: settlement.customer_mobile,
          companyName: settlement.company_name || "—",
          bankName: settlement.bank_name || "—",
          loanType: settlement.loanTypeLabel,
          disbursedAmount: settlement.disbursedAmount,
          inflowExpected: settlement.inflowExpected,
          inflowReceived: settlement.inflowReceived,
          corporatePaymentStatus: settlement.corporate_payment_status,
          caseStatus: settlement.case_status,
          isCaseApproved: settlement.isCaseApproved,
          isInflowSettled: settlement.isInflowSettled,
          hasSubDsa: settlement.hasSubDsa,
          dsaPartner: {
            id: settlement.dsa_id,
            dsaCode: settlement.dsa_code,
            name: settlement.dsa_name,
            firmName: settlement.dsa_firm_name,
            mobile: settlement.dsa_mobile,
            email: settlement.dsa_email,
          },
          subDsaPartner: settlement.hasSubDsa
            ? {
                id: settlement.resolved_sub_dsa_id,
                dsaCode: settlement.sub_dsa_code,
                name: settlement.sub_dsa_name,
                firmName: settlement.sub_dsa_firm_name,
                mobile: settlement.sub_dsa_mobile,
                email: settlement.sub_dsa_email,
              }
            : null,
          dsaPayableAmount: settlement.dsaPayableAmount,
          dsaApplicablePct: settlement.dsaApplicablePct,
          subDsaPayableAmount: settlement.subDsaPayableAmount,
          subDsaApplicablePct: settlement.subDsaApplicablePct,
          totalOutflow: settlement.totalOutflow,
          netProfit: settlement.netProfit,
        },
        dsaPayout,
        subDsaPayout,
      });
    } catch (err) {
      console.error("GET /api/payouts/by-case/:caseId error:", err);
      return res
        .status(err.statusCode || 500)
        .json({ status: false, message: err.message || "Failed to load case payout details." });
    }
  }
);

// ======================================================
// 2. DASHBOARD SUMMARY METRICS
// ======================================================
router.get(
  "/summary",
  requirePayoutPermission(["VIEW_DSA_PAYOUTS", "VIEW_SUB_DSA_PAYOUTS"]),
  async (req, res) => {
    try {
      await ensurePayoutManagementSchema();
      const canViewDsa = req.payoutPermissions.has("VIEW_DSA_PAYOUTS");
      const canViewSubDsa = req.payoutPermissions.has("VIEW_SUB_DSA_PAYOUTS");

      const [eligibleCountRow] = await queryPool(`
        SELECT COUNT(*) AS cnt
        FROM loan_case_payments lcp
        INNER JOIN loan_cases lc ON lcp.case_id = lc.id
        WHERE UPPER(COALESCE(lc.status, '')) IN ('ACCEPTED', 'APPROVED', 'VERIFIED')
          AND (
            UPPER(COALESCE(lcp.corporate_payment_status, '')) = 'RECEIVED'
            OR (COALESCE(lcp.corporate_amount, 0) > 0 AND COALESCE(lcp.corporate_received_amount, 0) >= COALESCE(lcp.corporate_amount, 0))
          )
      `);

      const [dsaAgg] = canViewDsa
        ? await queryPool(`SELECT COALESCE(SUM(total_payout_amount), 0) AS total_amt, COUNT(*) AS cnt FROM dsa_payouts`)
        : [{ total_amt: 0, cnt: 0 }];

      const [subDsaAgg] = canViewSubDsa
        ? await queryPool(`SELECT COALESCE(SUM(total_payout_amount), 0) AS total_amt, COUNT(*) AS cnt FROM sub_dsa_payouts`)
        : [{ total_amt: 0, cnt: 0 }];

      const allowedTypes = [];
      if (canViewDsa) allowedTypes.push("'DSA'");
      if (canViewSubDsa) allowedTypes.push("'SUB_DSA'");

      const typeClause =
        allowedTypes.length > 0 ? `payout_type IN (${allowedTypes.join(",")})` : "1=0";

      const [entriesAgg] = await queryPool(`
        SELECT
          COUNT(*) AS total_entries,
          COALESCE(SUM(amount), 0) AS total_paid,
          COALESCE(SUM(CASE WHEN DATE_FORMAT(payment_date, '%Y-%m') = DATE_FORMAT(CURDATE(), '%Y-%m') THEN amount ELSE 0 END), 0) AS current_month_paid
        FROM payout_payment_entries
        WHERE entry_status = 'COMPLETED' AND ${typeClause}
      `);

      const [companies] = [
        await queryPool(`SELECT id, company_name FROM companies ORDER BY company_name ASC`),
      ];

      return res.status(200).json({
        status: true,
        summary: {
          totalPaidSettlements: Number(eligibleCountRow?.cnt || 0),
          totalDsaPayoutAmount: roundMoney(dsaAgg?.total_amt || 0),
          totalSubDsaPayoutAmount: roundMoney(subDsaAgg?.total_amt || 0),
          totalPayoutEntries: Number(entriesAgg?.total_entries || 0),
          totalAmountPaid: roundMoney(entriesAgg?.total_paid || 0),
          currentMonthPayout: roundMoney(entriesAgg?.current_month_paid || 0),
          totalDsaVouchers: Number(dsaAgg?.cnt || 0),
          totalSubDsaVouchers: Number(subDsaAgg?.cnt || 0),
        },
        companies,
      });
    } catch (err) {
      console.error("GET /api/payouts/summary error:", err);
      return res.status(500).json({ status: false, message: "Failed to load payout summary." });
    }
  }
);

// ======================================================
// 3. ELIGIBLE PAID SETTLEMENTS LIST
// ======================================================
router.get(
  "/eligible-settlements",
  requirePayoutPermission(["VIEW_DSA_PAYOUTS", "VIEW_SUB_DSA_PAYOUTS"]),
  async (req, res) => {
    try {
      await ensurePayoutManagementSchema();
      const { search = "", payoutType = "ALL", companyId = "ALL", onlyPendingCreation = "false" } =
        req.query;

      const where = [
        "UPPER(COALESCE(lc.status, '')) IN ('ACCEPTED', 'APPROVED', 'VERIFIED')",
        `(
          UPPER(COALESCE(lcp.corporate_payment_status, '')) = 'RECEIVED'
          OR (COALESCE(lcp.corporate_amount, 0) > 0 AND COALESCE(lcp.corporate_received_amount, 0) >= COALESCE(lcp.corporate_amount, 0))
        )`,
      ];
      const params = [];

      if (companyId && companyId !== "ALL") {
        where.push("lc.company_id = ?");
        params.push(Number(companyId));
      }

      if (search && search.trim()) {
        const q = `%${search.trim()}%`;
        where.push(
          "(lc.case_number LIKE ? OR lc.customer_name LIKE ? OR dsa.name LIKE ? OR dsa.dsa_code LIKE ? OR COALESCE(sub_dsa.name, '') LIKE ? OR COALESCE(c.company_name, '') LIKE ?)"
        );
        params.push(q, q, q, q, q, q);
      }

      const rows = await queryPool(
        `
        SELECT
          lcp.id AS settlement_id,
          lcp.case_id,
          lcp.payment_percentage,
          lcp.loan_amount,
          lcp.payment_amount,
          lcp.sub_dsa_percentage,
          lcp.sub_dsa_amount,
          lcp.dsa_override_percentage,
          lcp.dsa_override_amount,
          lcp.corporate_amount,
          lcp.corporate_received_amount,
          lcp.corporate_payment_status,
          lcp.admin_profit,
          lcp.is_dsa_payout_released,
          lc.case_number,
          lc.customer_name,
          lc.sanction_amount,
          lc.payout_percentage AS case_payout_percentage,
          lc.calculated_commission,
          lc.status AS case_status,
          lc.is_car_loan,
          lc.company_id,
          c.company_name,
          b.bank_name,
          p.product_name,
          COALESCE(lcd.disbursement_amount, lcp.loan_amount, lc.sanction_amount, 0) AS disbursed_amount,
          dsa.id AS dsa_id,
          dsa.dsa_code,
          dsa.name AS dsa_name,
          sub_dsa.id AS resolved_sub_dsa_id,
          sub_dsa.dsa_code AS sub_dsa_code,
          sub_dsa.name AS sub_dsa_name,
          dp.id AS existing_dsa_payout_id,
          dp.voucher_number AS existing_dsa_voucher,
          dp.payment_status AS existing_dsa_status,
          sdp.id AS existing_sub_dsa_payout_id,
          sdp.voucher_number AS existing_sub_dsa_voucher,
          sdp.payment_status AS existing_sub_dsa_status
        FROM loan_case_payments lcp
        INNER JOIN loan_cases lc ON lcp.case_id = lc.id
        LEFT JOIN loan_case_disbursements lcd ON lcd.case_id = lc.id
        INNER JOIN dsa_users dsa ON lc.dsa_id = dsa.id
        LEFT JOIN dsa_users sub_dsa ON COALESCE(lcp.sub_dsa_id, lc.sub_dsa_id) = sub_dsa.id
        LEFT JOIN companies c ON lc.company_id = c.id
        LEFT JOIN banks b ON lc.bank_id = b.id
        LEFT JOIN products p ON lc.product_id = p.id
        LEFT JOIN dsa_payouts dp ON dp.settlement_id = lcp.id
        LEFT JOIN sub_dsa_payouts sdp ON sdp.settlement_id = lcp.id
        WHERE ${where.join(" AND ")}
        ORDER BY lcp.id DESC
        `,
        params
      );

      const formatted = rows
        .map((row) => {
          const hasSubDsa = Boolean(row.resolved_sub_dsa_id);
          const subDsaPayable = hasSubDsa ? roundMoney(row.sub_dsa_amount || 0) : 0;
          const totalOutflow = roundMoney(row.payment_amount ?? row.calculated_commission ?? 0);
          const dsaPayable = hasSubDsa
            ? roundMoney(
                row.dsa_override_amount !== null && row.dsa_override_amount !== undefined
                  ? row.dsa_override_amount
                  : Math.max(0, fromPaise(toPaise(totalOutflow) - toPaise(subDsaPayable)))
              )
            : totalOutflow;

          const subDsaPct = hasSubDsa ? Number(row.sub_dsa_percentage || 0) : 0;
          const dsaPct = hasSubDsa
            ? Number(
                row.dsa_override_percentage ??
                  Math.max(0, Number(row.payment_percentage || 0) - subDsaPct)
              )
            : Number(row.payment_percentage ?? row.case_payout_percentage ?? 0);

          const canCreateDsa = toPaise(dsaPayable) > 0 && !row.existing_dsa_payout_id;
          const canCreateSubDsa =
            hasSubDsa && toPaise(subDsaPayable) > 0 && !row.existing_sub_dsa_payout_id;

          return {
            settlementId: row.settlement_id,
            caseId: row.case_id,
            caseNumber: row.case_number,
            companyId: row.company_id,
            companyName: row.company_name || "—",
            customerName: row.customer_name,
            bankName: row.bank_name || "—",
            productName: row.product_name || "—",
            loanType: row.is_car_loan
              ? `${row.product_name || "Car Loan"} (Car Loan)`
              : row.product_name || "Loan",
            disbursedAmount: roundMoney(row.disbursed_amount),
            inflowAmount: roundMoney(row.corporate_received_amount || row.corporate_amount),
            dsaOutflow: dsaPayable,
            subDsaOutflow: subDsaPayable,
            totalOutflow,
            netProfit: roundMoney(row.admin_profit),
            dsaApplicablePct: Number(dsaPct.toFixed(2)),
            subDsaApplicablePct: Number(subDsaPct.toFixed(2)),
            caseStatus: row.case_status,
            corporatePaymentStatus: row.corporate_payment_status,
            isDsaPayoutReleased: Number(row.is_dsa_payout_released) === 1,
            dsaPartner: {
              id: row.dsa_id,
              dsaCode: row.dsa_code,
              name: row.dsa_name,
            },
            subDsaPartner: hasSubDsa
              ? {
                  id: row.resolved_sub_dsa_id,
                  dsaCode: row.sub_dsa_code,
                  name: row.sub_dsa_name,
                }
              : null,
            existingDsaPayout: row.existing_dsa_payout_id
              ? {
                  id: row.existing_dsa_payout_id,
                  voucherNumber: row.existing_dsa_voucher,
                  paymentStatus: row.existing_dsa_status,
                }
              : null,
            existingSubDsaPayout: row.existing_sub_dsa_payout_id
              ? {
                  id: row.existing_sub_dsa_payout_id,
                  voucherNumber: row.existing_sub_dsa_voucher,
                  paymentStatus: row.existing_sub_dsa_status,
                }
              : null,
            canCreateDsa,
            canCreateSubDsa,
          };
        })
        .filter((item) => {
          const typeFilter = String(payoutType).toUpperCase();
          if (typeFilter === "DSA") {
            return onlyPendingCreation === "true" ? item.canCreateDsa : toPaise(item.dsaOutflow) > 0;
          }
          if (typeFilter === "SUB_DSA") {
            return onlyPendingCreation === "true"
              ? item.canCreateSubDsa
              : Boolean(item.subDsaPartner) && toPaise(item.subDsaOutflow) > 0;
          }
          if (onlyPendingCreation === "true") {
            return item.canCreateDsa || item.canCreateSubDsa;
          }
          return true;
        });

      return res.status(200).json({ status: true, data: formatted });
    } catch (err) {
      console.error("GET /api/payouts/eligible-settlements error:", err);
      return res.status(500).json({ status: false, message: "Failed to fetch eligible settlements." });
    }
  }
);

// ======================================================
// 4. PAYOUT LISTING (FILTERED & PAGINATED)
// ======================================================
router.get(
  "/",
  requirePayoutPermission(["VIEW_DSA_PAYOUTS", "VIEW_SUB_DSA_PAYOUTS"]),
  async (req, res) => {
    try {
      await ensurePayoutManagementSchema();
      const page = Math.max(1, parseInt(req.query.page || "1", 10));
      const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || "20", 10)));
      const offset = (page - 1) * limit;

      const { baseSql, whereSql, params } = buildUnifiedFilterSql(
        req.query,
        req.payoutPermissions
      );

      if (!baseSql) {
        return res.status(200).json({
          status: true,
          data: [],
          pagination: { page, limit, total: 0, totalPages: 0 },
        });
      }

      const [countRow] = await queryPool(
        `SELECT COUNT(*) AS total FROM ${baseSql} WHERE ${whereSql}`,
        params
      );
      const total = Number(countRow?.total || 0);

      const rows = await queryPool(
        `SELECT * FROM ${baseSql}
         WHERE ${whereSql}
         ORDER BY COALESCE(u.latest_payment_date, DATE(u.created_at)) DESC, u.created_at DESC, u.id DESC
         LIMIT ? OFFSET ?`,
        [...params, limit, offset]
      );

      const formatted = rows.map((r) => ({
        ...r,
        total_payout_amount: roundMoney(r.total_payout_amount),
        total_paid_amount: roundMoney(r.total_paid_amount),
        remaining_amount: roundMoney(r.remaining_amount),
        disbursed_amount: roundMoney(r.disbursed_amount),
        commission_percentage: Number(r.commission_percentage || 0),
        loan_type_label: r.is_car_loan
          ? `${r.product_name || "Car Loan"} (Car Loan)`
          : r.product_name || "Loan",
      }));

      return res.status(200).json({
        status: true,
        data: formatted,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
        },
      });
    } catch (err) {
      console.error("GET /api/payouts error:", err);
      return res.status(500).json({ status: false, message: "Failed to fetch payout records." });
    }
  }
);

// ======================================================
// 5. CREATE DSA PAYOUT (INDEPENDENT)
// ======================================================
router.post(
  "/dsa",
  requirePayoutPermission("CREATE_PAYOUT"),
  handleProofUpload,
  async (req, res) => {
    try {
      const settlementId = Number(req.body.settlementId || req.body.settlement_id);
      if (!Number.isInteger(settlementId) || settlementId <= 0) {
        return res.status(400).json({ status: false, message: "Valid settlementId is required." });
      }

      const result = await withTransaction(async (conn) => {
        const actorId = await resolveActorUserId(conn, req.user);
        return createSinglePayoutInTx(conn, {
          req,
          payoutType: "DSA",
          settlementId,
          payload: req.body,
          file: req.file,
          actorId,
        });
      });

      const io = req.app.get("io");
      if (io) {
        io.emit("payout_updated", { payoutType: "DSA", id: result.payout.id });
        io.emit("dashboardUpdated", { caseId: result.payout.case_id });
      }

      return res.status(201).json({
        status: true,
        message: `DSA Payout ${result.voucherNumber} created successfully.`,
        data: result.payout,
        initialEntry: result.initialEntry,
      });
    } catch (err) {
      console.error("POST /api/payouts/dsa error:", err);
      return res
        .status(err.statusCode || 500)
        .json({ status: false, message: err.message || "Failed to create DSA payout." });
    }
  }
);

// ======================================================
// 6. CREATE SUB-DSA PAYOUT (INDEPENDENT)
// ======================================================
router.post(
  "/sub-dsa",
  requirePayoutPermission("CREATE_PAYOUT"),
  handleProofUpload,
  async (req, res) => {
    try {
      const settlementId = Number(req.body.settlementId || req.body.settlement_id);
      if (!Number.isInteger(settlementId) || settlementId <= 0) {
        return res.status(400).json({ status: false, message: "Valid settlementId is required." });
      }

      const result = await withTransaction(async (conn) => {
        const actorId = await resolveActorUserId(conn, req.user);
        return createSinglePayoutInTx(conn, {
          req,
          payoutType: "SUB_DSA",
          settlementId,
          payload: req.body,
          file: req.file,
          actorId,
        });
      });

      const io = req.app.get("io");
      if (io) {
        io.emit("payout_updated", { payoutType: "SUB_DSA", id: result.payout.id });
        io.emit("dashboardUpdated", { caseId: result.payout.case_id });
      }

      return res.status(201).json({
        status: true,
        message: `Sub-DSA Payout ${result.voucherNumber} created successfully.`,
        data: result.payout,
        initialEntry: result.initialEntry,
      });
    } catch (err) {
      console.error("POST /api/payouts/sub-dsa error:", err);
      return res
        .status(err.statusCode || 500)
        .json({ status: false, message: err.message || "Failed to create Sub-DSA payout." });
    }
  }
);

// ======================================================
// 7. BULK PAYOUT CREATION (SEPARATE RECORDS & VOUCHERS)
// ======================================================
router.post(
  "/bulk-create",
  requirePayoutPermission("BULK_PAYOUT_CREATION"),
  async (req, res) => {
    try {
      const payoutType = normalizePayoutType(req.body.payoutType);
      const items = Array.isArray(req.body.items) ? req.body.items : [];

      if (!payoutType) {
        return res.status(400).json({
          status: false,
          message: "payoutType must be either DSA or SUB_DSA.",
        });
      }
      if (items.length === 0) {
        return res.status(400).json({
          status: false,
          message: "At least one settlement must be selected for bulk payout creation.",
        });
      }

      const hasInitialPayments = items.some((it) => toPaise(it.amount) > 0);
      if (hasInitialPayments && !req.payoutPermissions.has("ADD_PAYMENT_ENTRY")) {
        return res.status(403).json({
          status: false,
          message: "Missing ADD_PAYMENT_ENTRY permission for recording initial bulk payments.",
        });
      }

      const created = await withTransaction(async (conn) => {
        const actorId = await resolveActorUserId(conn, req.user);
        const results = [];

        for (const item of items) {
          const settlementId = Number(item.settlementId || item.settlement_id);
          if (!Number.isInteger(settlementId) || settlementId <= 0) {
            const err = new Error("Invalid settlementId inside bulk items.");
            err.statusCode = 400;
            throw err;
          }
          const createdOne = await createSinglePayoutInTx(conn, {
            req,
            payoutType,
            settlementId,
            payload: item,
            file: null,
            actorId,
          });
          results.push(createdOne);
        }
        return results;
      });

      const io = req.app.get("io");
      if (io) io.emit("payout_updated", { payoutType, bulkCount: created.length });

      return res.status(201).json({
        status: true,
        message: `Created ${created.length} independent ${payoutType === "SUB_DSA" ? "Sub-DSA" : "DSA"} payout record(s).`,
        data: created.map((c) => ({
          id: c.payout.id,
          payoutType: c.payoutType,
          voucherNumber: c.voucherNumber,
          caseId: c.payout.case_id,
          settlementId: c.payout.settlement_id,
          totalPayoutAmount: roundMoney(c.payout.total_payout_amount),
          totalPaidAmount: roundMoney(c.payout.total_paid_amount),
          remainingAmount: roundMoney(c.payout.remaining_amount),
          paymentStatus: c.payout.payment_status,
        })),
      });
    } catch (err) {
      console.error("POST /api/payouts/bulk-create error:", err);
      return res
        .status(err.statusCode || 500)
        .json({ status: false, message: err.message || "Bulk payout creation failed." });
    }
  }
);

// ======================================================
// 8. INDIVIDUAL PAYMENT RECEIPT & PAYMENT REVERSAL
// ======================================================
router.get(
  "/payments/:paymentId/receipt",
  requirePayoutPermission("PRINT_RECEIPT"),
  async (req, res) => {
    try {
      await ensurePayoutManagementSchema();
      const paymentId = Number(req.params.paymentId);
      if (!Number.isInteger(paymentId) || paymentId <= 0) {
        return res.status(400).json({ status: false, message: "Invalid payment entry ID." });
      }

      const [entry] = await queryPool(
        `SELECT e.*, cu.name AS created_by_name, ru.name AS reversed_by_name
         FROM payout_payment_entries e
         LEFT JOIN users cu ON e.created_by = cu.id
         LEFT JOIN users ru ON e.reversed_by = ru.id
         WHERE e.id = ? LIMIT 1`,
        [paymentId]
      );
      if (!entry) {
        return res.status(404).json({ status: false, message: "Payment entry not found." });
      }

      const payout = await fetchFullPayoutDetail(
        entry.payout_type,
        entry.payout_id,
        req.payoutPermissions
      );
      if (!payout) {
        return res.status(404).json({ status: false, message: "Parent payout record not found." });
      }

      const previousPaise = (payout.paymentEntries || [])
        .filter((item) => item.entry_status === "COMPLETED" && item.id < entry.id)
        .reduce((acc, item) => acc + toPaise(item.amount), 0);

      return res.status(200).json({
        status: true,
        receipt: {
          documentTitle:
            entry.payout_type === "SUB_DSA"
              ? "SUB-DSA INDIVIDUAL PAYMENT RECEIPT"
              : "DSA INDIVIDUAL PAYMENT RECEIPT",
          payoutType: entry.payout_type,
          receiptNumber: entry.receipt_number,
          voucherNumber: payout.voucher_number,
          companyHeader: payout.companyHeader,
          payout,
          entry: { ...entry, amount: roundMoney(entry.amount) },
          financialSummary: {
            totalApprovedPayout: payout.total_payout_amount,
            commissionPercentage: payout.commission_percentage,
            previousPayments: fromPaise(previousPaise),
            currentPayment: roundMoney(entry.amount),
            totalPaidToDate: payout.total_paid_amount,
            remainingAmount: payout.remaining_amount,
          },
        },
      });
    } catch (err) {
      console.error("GET /api/payouts/payments/:paymentId/receipt error:", err);
      return res
        .status(err.statusCode || 500)
        .json({ status: false, message: err.message || "Failed to generate individual receipt." });
    }
  }
);

router.post(
  "/payments/:paymentId/reverse",
  requirePayoutPermission("REVERSE_PAYMENT"),
  async (req, res) => {
    try {
      const paymentId = Number(req.params.paymentId);
      const reason = String(req.body.reason || "").trim();

      if (!Number.isInteger(paymentId) || paymentId <= 0) {
        return res.status(400).json({ status: false, message: "Invalid payment entry ID." });
      }
      if (reason.length < 5) {
        return res.status(400).json({
          status: false,
          message: "A detailed reversal reason (at least 5 characters) is mandatory.",
        });
      }

      const result = await withTransaction(async (conn) => {
        const actorId = await resolveActorUserId(conn, req.user);
        const [entry] = await queryConn(
          conn,
          `SELECT * FROM payout_payment_entries WHERE id = ? FOR UPDATE`,
          [paymentId]
        );
        if (!entry) {
          const err = new Error("Payment entry not found.");
          err.statusCode = 404;
          throw err;
        }
        if (entry.entry_status === "REVERSED") {
          const err = new Error(`Payment entry ${entry.receipt_number} is already reversed.`);
          err.statusCode = 409;
          throw err;
        }

        await queryConn(
          conn,
          `UPDATE payout_payment_entries
           SET entry_status = 'REVERSED', reversed_by = ?, reversed_at = NOW(), reversal_reason = ?
           WHERE id = ?`,
          [actorId, reason, paymentId]
        );

        const updatedTotals = await recalculatePayoutFromEntries(
          conn,
          entry.payout_type,
          entry.payout_id
        );

        await recordPayoutAudit(conn, {
          req,
          payoutType: entry.payout_type,
          payoutId: entry.payout_id,
          paymentEntryId: paymentId,
          action: "REVERSE_PAYMENT_ENTRY",
          oldValues: {
            entry_status: "COMPLETED",
            amount: roundMoney(entry.amount),
            total_paid_amount: Number(updatedTotals.previousRow.total_paid_amount),
            payment_status: updatedTotals.previousRow.payment_status,
          },
          newValues: {
            entry_status: "REVERSED",
            reversal_reason: reason,
            total_paid_amount: updatedTotals.totalPaidAmount,
            remaining_amount: updatedTotals.remainingAmount,
            payment_status: updatedTotals.paymentStatus,
          },
          reason,
          summary: `Reversed payment ${entry.receipt_number} (Rs.${roundMoney(entry.amount)}) on ${updatedTotals.previousRow.voucher_number}`,
          entityName: updatedTotals.previousRow.voucher_number,
          actorId,
        });

        return { entryId: paymentId, receiptNumber: entry.receipt_number, updatedTotals };
      });

      const io = req.app.get("io");
      if (io) {
        io.emit("payout_updated", { reversedPaymentId: paymentId });
        io.emit("dashboardUpdated", { reversedPaymentId: paymentId });
      }

      return res.status(200).json({
        status: true,
        message: `Payment ${result.receiptNumber} reversed and balances recalculated.`,
        data: result.updatedTotals,
      });
    } catch (err) {
      console.error("POST /api/payouts/payments/:paymentId/reverse error:", err);
      return res
        .status(err.statusCode || 500)
        .json({ status: false, message: err.message || "Failed to reverse payment." });
    }
  }
);

// ======================================================
// 9. BULK VOUCHER PRINT / PDF PAYLOADS
// ======================================================
router.post(
  "/bulk-pdf",
  requirePayoutPermission("DOWNLOAD_PDF"),
  async (req, res) => {
    try {
      await ensurePayoutManagementSchema();
      const items = Array.isArray(req.body.items) ? req.body.items : [];
      if (items.length === 0) {
        return res.status(400).json({ status: false, message: "No payouts specified for PDF export." });
      }

      const vouchers = [];
      for (const item of items) {
        const payoutType = normalizePayoutType(item.payoutType);
        const id = Number(item.id);
        if (!payoutType || !Number.isInteger(id) || id <= 0) continue;
        const detail = await fetchFullPayoutDetail(payoutType, id, req.payoutPermissions);
        if (detail) {
          vouchers.push({
            documentTitle:
              payoutType === "SUB_DSA" ? "SUB-DSA PAYOUT VOUCHER" : "DSA PAYOUT VOUCHER",
            payoutType,
            ...detail,
          });
        }
      }

      return res.status(200).json({ status: true, vouchers });
    } catch (err) {
      console.error("POST /api/payouts/bulk-pdf error:", err);
      return res
        .status(err.statusCode || 500)
        .json({ status: false, message: err.message || "Failed to build bulk PDF vouchers." });
    }
  }
);

// ======================================================
// SHARED HANDLERS FOR /:type/:id AND /:id
// ======================================================
async function handleGetDetail(req, res) {
  try {
    await ensurePayoutManagementSchema();
    const { payoutType, payoutId } = await resolveTargetPayout(req);
    const detail = await fetchFullPayoutDetail(payoutType, payoutId, req.payoutPermissions);
    if (!detail) {
      return res.status(404).json({ status: false, message: "Payout record not found." });
    }
    return res.status(200).json({ status: true, data: detail });
  } catch (err) {
    console.error("GET payout detail error:", err);
    return res
      .status(err.statusCode || 500)
      .json({ status: false, message: err.message || "Failed to fetch payout details." });
  }
}

async function handleUpdatePayout(req, res) {
  try {
    const { payoutType, payoutId } = await resolveTargetPayout(req);
    const approveRequested = req.body.approve === true;
    if (approveRequested && !req.payoutPermissions.has("APPROVE_PAYOUT")) {
      return res.status(403).json({ status: false, message: "Missing APPROVE_PAYOUT permission." });
    }

    const updated = await withTransaction(async (conn) => {
      const actorId = await resolveActorUserId(conn, req.user);
      const table = payoutType === "SUB_DSA" ? "sub_dsa_payouts" : "dsa_payouts";
      const [existing] = await queryConn(
        conn,
        `SELECT * FROM ${table} WHERE id = ? FOR UPDATE`,
        [payoutId]
      );
      if (!existing) {
        const err = new Error("Payout record not found.");
        err.statusCode = 404;
        throw err;
      }

      const nextRemarks =
        req.body.remarks !== undefined ? String(req.body.remarks || "").trim() : existing.remarks;
      const approvedBySql = approveRequested ? ", approved_by = ?, approved_at = NOW()" : "";
      const params = approveRequested
        ? [nextRemarks, actorId, payoutId]
        : [nextRemarks, payoutId];

      await queryConn(
        conn,
        `UPDATE ${table} SET remarks = ?${approvedBySql} WHERE id = ?`,
        params
      );

      const totals = await recalculatePayoutFromEntries(conn, payoutType, payoutId);

      await recordPayoutAudit(conn, {
        req,
        payoutType,
        payoutId,
        action: approveRequested ? "APPROVE_PAYOUT" : "UPDATE_PAYOUT",
        oldValues: { remarks: existing.remarks, approved_by: existing.approved_by },
        newValues: { remarks: nextRemarks, approved_by: approveRequested ? actorId : existing.approved_by },
        reason: nextRemarks,
        summary: `${approveRequested ? "Approved" : "Updated"} ${existing.voucher_number}`,
        entityName: existing.voucher_number,
        actorId,
      });

      return totals;
    });

    return res.status(200).json({
      status: true,
      message: "Payout updated successfully.",
      data: updated,
    });
  } catch (err) {
    console.error("PUT payout error:", err);
    return res
      .status(err.statusCode || 500)
      .json({ status: false, message: err.message || "Failed to update payout." });
  }
}

async function handleAddPayment(req, res) {
  try {
    const { payoutType, payoutId } = await resolveTargetPayout(req);
    const actorId = await resolveActorUserId({ query: (s, p, cb) => db.query(s, p, cb) }, req.user);

    const result = await withTransaction(async (conn) => {
      return addPaymentEntryInTx(conn, {
        req,
        payoutType,
        payoutId,
        payload: req.body,
        file: req.file,
        actorId,
      });
    });

    const io = req.app.get("io");
    if (io) {
      io.emit("payout_updated", { payoutType, id: payoutId });
      io.emit("dashboardUpdated", { payoutType, id: payoutId });
    }

    return res.status(201).json({
      status: true,
      message: `Payment ${result.entry.receipt_number} recorded on ${result.voucherNumber}.`,
      data: result.entry,
      summary: result.updatedTotals,
    });
  } catch (err) {
    console.error("POST payout payment error:", err);
    return res
      .status(err.statusCode || 500)
      .json({ status: false, message: err.message || "Failed to add payment entry." });
  }
}

async function handleGetPayments(req, res) {
  try {
    await ensurePayoutManagementSchema();
    const { payoutType, payoutId } = await resolveTargetPayout(req);
    const entries = await queryPool(
      `SELECT e.*, cu.name AS created_by_name, ru.name AS reversed_by_name
       FROM payout_payment_entries e
       LEFT JOIN users cu ON e.created_by = cu.id
       LEFT JOIN users ru ON e.reversed_by = ru.id
       WHERE e.payout_type = ? AND e.payout_id = ?
       ORDER BY e.payment_date ASC, e.id ASC`,
      [payoutType, payoutId]
    );
    return res.status(200).json({
      status: true,
      data: entries.map((e) => ({ ...e, amount: roundMoney(e.amount) })),
    });
  } catch (err) {
    console.error("GET payout payments error:", err);
    return res
      .status(err.statusCode || 500)
      .json({ status: false, message: err.message || "Failed to fetch payment history." });
  }
}

async function handleGetReceiptOrPdf(req, res) {
  try {
    await ensurePayoutManagementSchema();
    const { payoutType, payoutId } = await resolveTargetPayout(req);
    const detail = await fetchFullPayoutDetail(payoutType, payoutId, req.payoutPermissions);
    if (!detail) {
      return res.status(404).json({ status: false, message: "Payout record not found." });
    }

    return res.status(200).json({
      status: true,
      voucher: {
        documentTitle:
          payoutType === "SUB_DSA" ? "SUB-DSA PAYOUT VOUCHER" : "DSA PAYOUT VOUCHER",
        payoutType,
        ...detail,
      },
    });
  } catch (err) {
    console.error("GET payout receipt/pdf error:", err);
    return res
      .status(err.statusCode || 500)
      .json({ status: false, message: err.message || "Failed to load payout voucher." });
  }
}

// Explicit typed routes (recommended)
router.get(
  "/:type/:id/payments",
  requirePayoutPermission("VIEW_PAYMENT_HISTORY"),
  handleGetPayments
);
router.post(
  "/:type/:id/payments",
  requirePayoutPermission("ADD_PAYMENT_ENTRY"),
  handleProofUpload,
  handleAddPayment
);
router.get(
  "/:type/:id/receipt",
  requirePayoutPermission("PRINT_RECEIPT"),
  handleGetReceiptOrPdf
);
router.get(
  "/:type/:id/pdf",
  requirePayoutPermission("DOWNLOAD_PDF"),
  handleGetReceiptOrPdf
);
router.get(
  "/:type/:id",
  requirePayoutPermission(["VIEW_DSA_PAYOUTS", "VIEW_SUB_DSA_PAYOUTS"]),
  handleGetDetail
);
router.put(
  "/:type/:id",
  requirePayoutPermission(["EDIT_PAYOUT", "APPROVE_PAYOUT"]),
  handleUpdatePayout
);

// Compatibility aliases matching /:id?type=DSA|SUB_DSA
router.get(
  "/:id/payments",
  requirePayoutPermission("VIEW_PAYMENT_HISTORY"),
  handleGetPayments
);
router.post(
  "/:id/payments",
  requirePayoutPermission("ADD_PAYMENT_ENTRY"),
  handleProofUpload,
  handleAddPayment
);
router.get(
  "/:id/receipt",
  requirePayoutPermission("PRINT_RECEIPT"),
  handleGetReceiptOrPdf
);
router.get(
  "/:id/pdf",
  requirePayoutPermission("DOWNLOAD_PDF"),
  handleGetReceiptOrPdf
);
router.get(
  "/:id",
  requirePayoutPermission(["VIEW_DSA_PAYOUTS", "VIEW_SUB_DSA_PAYOUTS"]),
  handleGetDetail
);
router.put(
  "/:id",
  requirePayoutPermission(["EDIT_PAYOUT", "APPROVE_PAYOUT"]),
  handleUpdatePayout
);

module.exports = router;
