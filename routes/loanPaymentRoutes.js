const express = require("express");

const router = express.Router();

const db = require("../db");

// ======================================================
// MIDDLEWARE
// ======================================================

const authenticateAndAuthorize = require("../middleware/authMiddleware");
const { logAuditAction } = require("../utils/auditLogger");
const { ensureDsaPayoutSchema } = require("../utils/ensureDsaPayoutSchema");

// ======================================================
// NOTIFICATION HELPER
// ======================================================

const { notifyAllAdmins } = require("../utils/notificationHelper");

// ======================================================
// VALIDATION
// ======================================================

const {
  validateLoanPayment,
  getPaymentPercentage,
  calculatePaymentAmount,
} = require("../validations/loanPaymentValidation");

// ======================================================
// DATABASE QUERY HELPER
// ======================================================

const query = (sql, params = []) => {
  return new Promise((resolve, reject) => {
    db.query(sql, params, (err, result) => {
      if (err) {
        reject(err);
      } else {
        resolve(result);
      }
    });
  });
};

// ======================================================
// POST - CREATE PHASE 6 PAYMENT
// ======================================================
//
// POST
// /api/loan-payment/add
//
// Body:
//
// {
//   "case_id": 1,
//   "payment_option": "SPOT_48_HOURS"
// }
//
// OR
//
// {
//   "case_id": 1,
//   "payment_option": "AFTER_5_DAYS"
// }
//
// ======================================================

router.post(
  "/add",

  // ====================================================
  // AUTHENTICATION
  // ====================================================

  authenticateAndAuthorize(),

  async (req, res) => {
    try {
      // ==================================================
      // STEP 1 - GET DSA ID
      // ==================================================

      const dsaId = req.user?.id;

      if (!dsaId) {
        return res.status(401).json({
          status: false,
          message: "DSA authentication information not found",
        });
      }

      // ==================================================
      // STEP 2 - VALIDATE REQUEST BODY
      // ==================================================

      const validationResult = validateLoanPayment({
        case_id: req.body.case_id,
        payment_option: req.body.payment_option,
        sub_dsa_percentage: req.body.sub_dsa_percentage,
      });

      if (!validationResult.success) {
        return res.status(400).json({
          status: false,
          message: "Validation failed",

          errors: validationResult.error.issues.map((issue) => ({
            field: issue.path.join("."),
            message: issue.message,
          })),
        });
      }

      // ==================================================
      // STEP 3 - GET CLEAN DATA
      // ==================================================

      const {
        case_id: validatedCaseId,
        payment_option: validatedPaymentOption,
        sub_dsa_percentage: validatedSubDsaPct,
      } = validationResult.data;

      // ==================================================
      // STEP 4 - CHECK DSA
      // ==================================================

      const dsaResult = await query(
        `
        SELECT
          id,
          dsa_code,
          name,
          email,
          status
        FROM dsa_users
        WHERE id = ?
        LIMIT 1
        `,
        [dsaId],
      );

      if (dsaResult.length === 0) {
        return res.status(404).json({
          status: false,
          message: "DSA user not found",
        });
      }

      // ==================================================
      // STEP 5 - CHECK DSA ACTIVE
      // ==================================================

      if (String(dsaResult[0].status).toLowerCase() !== "active") {
        return res.status(403).json({
          status: false,
          message: "DSA account is inactive",
        });
      }

      // ==================================================
      // STEP 6 - CHECK LOAN CASE OWNERSHIP
      // ==================================================

      const caseResult = await query(
        `
        SELECT
          lc.id,
          lc.case_number,
          lc.dsa_id,
          lc.sub_dsa_id,
          lc.bank_id,
          lc.product_id,
          lc.payout_option_id,
          lc.customer_name,
          lc.sanction_amount,
          lc.payout_percentage,
          lc.company_id,
          lc.status,
          c.spot_payment_percentage,
          c.five_days_payment_percentage
        FROM loan_cases lc
        LEFT JOIN companies c ON lc.company_id = c.id
        WHERE lc.id = ?
          AND lc.dsa_id = ?
        LIMIT 1
        `,
        [validatedCaseId, dsaId],
      );

      if (caseResult.length === 0) {
        return res.status(404).json({
          status: false,
          message: "Loan case not found for this DSA",
        });
      }

      const loanCase = caseResult[0];

      // ==================================================
      // STEP 7 - CHECK PHASE 4 EXISTS
      // ==================================================

      const phase4Result = await query(
        `
        SELECT
          id,
          case_id,
          disbursement_type,
          disbursement_amount,
          disbursement_date
        FROM loan_case_disbursements
        WHERE case_id = ?
        LIMIT 1
        `,
        [validatedCaseId],
      );

      if (phase4Result.length === 0) {
        return res.status(400).json({
          status: false,
          message: "Phase 4 disbursement details are required before Phase 6",
        });
      }

      // ==================================================
      // STEP 8 - CHECK EXISTING PHASE 6
      // ==================================================

      const existingPayment = await query(
        `
        SELECT
          id,
          case_id,
          payment_option,
          payment_percentage,
          loan_amount,
          payment_amount
        FROM loan_case_payments
        WHERE case_id = ?
        LIMIT 1
        `,
        [validatedCaseId],
      );

      if (existingPayment.length > 0) {
        return res.status(409).json({
          status: false,
          message: "Phase 6 payment details already exist for this case",
          data: existingPayment[0],
        });
      }

      // ==================================================
      // STEP 9 - GET RESOLVED PERCENTAGE
      // ==================================================

      let paymentPercentage = null;

      // Check request body payout_percentage
      if (req.body.payout_percentage !== undefined && req.body.payout_percentage !== null) {
        const bp = Number(req.body.payout_percentage);
        if (!isNaN(bp) && bp > 0) {
          paymentPercentage = bp;
        }
      }

      // Check loanCase.payout_percentage
      if ((paymentPercentage === null || paymentPercentage <= 0) &&
        loanCase.payout_percentage !== null &&
        loanCase.payout_percentage !== undefined &&
        Number(loanCase.payout_percentage) > 0
      ) {
        paymentPercentage = Number(loanCase.payout_percentage);
      }

      // Fallback to legacy options if available
      if (paymentPercentage === null || paymentPercentage <= 0) {
        paymentPercentage = getPaymentPercentage(validatedPaymentOption);
      }

      if (paymentPercentage === null || !Number.isFinite(paymentPercentage)) {
        return res.status(400).json({
          status: false,
          message: "Invalid payment option",
        });
      }

      // ==================================================
      // STEP 10 - GET DISBURSED LOAN AMOUNT
      // ==================================================

      const isPartDisbursement =
        String(phase4Result[0]?.disbursement_type || "").toUpperCase() === "PART";
      const disbursedAmount =
        isPartDisbursement && Number(phase4Result[0]?.disbursement_amount) > 0
          ? Number(phase4Result[0].disbursement_amount)
          : Number(loanCase.sanction_amount);

      if (!Number.isFinite(disbursedAmount) || disbursedAmount <= 0) {
        return res.status(400).json({
          status: false,
          message: "Invalid loan amount for this case",
        });
      }

      // ==================================================
      // STEP 11 - CALCULATE PAYMENT & CORPORATE INFLOW
      // ==================================================

      const paymentAmount = calculatePaymentAmount(
        disbursedAmount,
        paymentPercentage,
      );

      // Calculate Sub-DSA Commission & Master DSA Overriding Margin if lead was introduced by Sub-DSA
      let subDsaPercentage = null;
      let subDsaAmount = null;
      let dsaOverridePercentage = null;
      let dsaOverrideAmount = null;

      if (loanCase.sub_dsa_id) {
        // 1. Fetch pre-configured Sub-DSA payout rate directly from database
        if (loanCase.bank_id && loanCase.product_id) {
          try {
            const subRateRows = await query(
              "SELECT payout_percentage FROM dsa_product_payout_rates WHERE dsa_id = ? AND bank_id = ? AND product_id = ? LIMIT 1",
              [loanCase.sub_dsa_id, loanCase.bank_id, loanCase.product_id]
            );
            if (subRateRows && subRateRows.length > 0 && Number(subRateRows[0].payout_percentage) > 0) {
              subDsaPercentage = Number(subRateRows[0].payout_percentage);
            }
          } catch (srErr) {
            console.error("Failed to query sub-dsa configured rate:", srErr);
          }
        }

        // 2. Fallback to passed sub_dsa_percentage if available
        if (subDsaPercentage === null && validatedSubDsaPct !== undefined && validatedSubDsaPct !== null && !isNaN(Number(validatedSubDsaPct))) {
          subDsaPercentage = Number(validatedSubDsaPct);
        }

        if (subDsaPercentage !== null) {
          if (subDsaPercentage > paymentPercentage) {
            return res.status(400).json({
              status: false,
              message: `Sub-DSA share (${subDsaPercentage}%) cannot be higher than Master DSA base commission (${paymentPercentage}%)`,
            });
          }
          subDsaAmount = Math.round(((disbursedAmount * subDsaPercentage) / 100) * 100) / 100;
          dsaOverridePercentage = Math.max(0, Math.round((paymentPercentage - subDsaPercentage) * 100) / 100);
          dsaOverrideAmount = Math.max(0, Math.round((paymentAmount - subDsaAmount) * 100) / 100);
        }
      }

      // Auto-populate Corporate Inflow Rate & Revenue from Bank Master (bank_product_payout_options)
      // LentFin receives 95% of the Bank Master rate from the Corporate company (e.g. 1% -> 0.95%)
      let corporateRate = null;
      if (loanCase.bank_id && loanCase.product_id) {
        try {
          const bankOptionRows = await query(
            "SELECT payout_percentage FROM bank_product_payout_options WHERE bank_id = ? AND product_id = ? ORDER BY id DESC LIMIT 1",
            [loanCase.bank_id, loanCase.product_id]
          );
          if (bankOptionRows && bankOptionRows.length > 0 && Number(bankOptionRows[0].payout_percentage) > 0) {
            corporateRate = Math.round(((Number(bankOptionRows[0].payout_percentage) * 95) / 100) * 10000) / 10000;
          }
        } catch (bErr) {
          console.error("Failed to query bank master rate:", bErr);
        }
      }

      // Fallback to payout_option_id if linked
      if (corporateRate === null && loanCase.payout_option_id) {
        try {
          const optRows = await query(
            "SELECT payout_percentage FROM bank_product_payout_options WHERE id = ? LIMIT 1",
            [loanCase.payout_option_id]
          );
          if (optRows && optRows.length > 0 && Number(optRows[0].payout_percentage) > 0) {
            corporateRate = Math.round(((Number(optRows[0].payout_percentage) * 95) / 100) * 10000) / 10000;
          }
        } catch (e) {}
      }

      const corporateAmount =
        corporateRate !== null
          ? Math.round(((disbursedAmount * corporateRate) / 100) * 100) / 100
          : null;

      const adminProfit =
        corporateAmount !== null
          ? Math.round((corporateAmount - paymentAmount) * 100) / 100
          : null;

      // ==================================================
      // STEP 12 - INSERT PHASE 6
      // ==================================================

      const insertResult = await query(
        `
        INSERT INTO loan_case_payments (
          case_id,
          payment_option,
          payment_percentage,
          loan_amount,
          payment_amount,
          sub_dsa_id,
          sub_dsa_percentage,
          sub_dsa_amount,
          dsa_override_percentage,
          dsa_override_amount,
          sub_dsa_payout_status,
          corporate_rate,
          corporate_amount,
          admin_profit,
          corporate_received_amount,
          corporate_payment_status
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, 0.00, 'PENDING')
        `,
        [
          validatedCaseId,
          validatedPaymentOption,
          paymentPercentage,
          disbursedAmount,
          paymentAmount,
          loanCase.sub_dsa_id || null,
          subDsaPercentage,
          subDsaAmount,
          dsaOverridePercentage,
          dsaOverrideAmount,
          corporateRate,
          corporateAmount,
          adminProfit,
        ],
      );

      // ==================================================
      // STEP 13 - GET CREATED PAYMENT
      // ==================================================

      const paymentResult = await query(
        `
        SELECT
          lcp.id,
          lcp.case_id,
          lcp.payment_option,
          lcp.payment_percentage,
          lcp.loan_amount,
          lcp.payment_amount,
          lcp.created_at,
          lcp.updated_at,

          lc.case_number,
          lc.customer_name,
          lc.sanction_amount,

          dsa.id AS dsa_id,
          dsa.dsa_code,
          dsa.name AS dsa_name,
          dsa.email AS dsa_email

        FROM loan_case_payments lcp

        INNER JOIN loan_cases lc
          ON lcp.case_id = lc.id

        INNER JOIN dsa_users dsa
          ON lc.dsa_id = dsa.id

        WHERE lcp.id = ?
          AND lc.dsa_id = ?

        LIMIT 1
        `,
        [insertResult.insertId, dsaId],
      );

      // ==================================================
      // STEP 13.5 - MARK LOAN CASE AS SUBMITTED
      //
      // Phase 6 (Payment) is the FINAL step of the whole
      // multi-phase flow (Case -> SM/ASM -> Phase 4 ->
      // Phase 6). All earlier phases are just "next" steps
      // saved from the frontend. Once Phase 6 is added,
      // the case is considered fully submitted by the DSA.
      // ==================================================

      await query(
        `
        UPDATE loan_cases
        SET status = 'SUBMITTED'
        WHERE id = ?
        `,
        [validatedCaseId],
      );

      // ==================================================
      // STEP 13.6 - NOTIFY ADMIN (CORPORATE DSA)
      //
      // This is the ONLY notification point for the entire
      // case flow. Admin gets notified here once, after the
      // DSA has completed every phase and finally submitted
      // the case via Phase 6 payment.
      //
      // notifyAllAdmins() already swallows its own errors
      // internally, so this can never break the actual
      // payment save above.
      // ==================================================

      await notifyAllAdmins({
        notificationType: "DSA_CASE_SUBMITTED",
        title: "Loan Case Submitted",
        message: `${dsaResult[0].name} has submitted loan case ${loanCase.case_number} for customer ${loanCase.customer_name}. All phases completed.`,
        entityType: "LOAN_CASE",
        entityId: validatedCaseId,
      });
      // ==================================================
      // SOCKET.IO EVENT
      // ==================================================

      const io = req.app.get("io");

      // Admin Dashboard Refresh
      io.to("admin").emit("dashboardUpdated", {
        type: "paymentAdded",
        caseId: validatedCaseId,
        paymentId: insertResult.insertId,
      });

      // Particular DSA Dashboard Refresh
      io.to(`dsa_${dsaId}`).emit("dashboardUpdated", {
        type: "paymentAdded",
        caseId: validatedCaseId,
        paymentId: insertResult.insertId,
      });

      // Admin Notification Bell Refresh
      io.to("admin").emit("newNotification", {
        type: "DSA_CASE_SUBMITTED",
        caseId: validatedCaseId,
      });

      // ==================================================
      // STEP 14 - SUCCESS
      // ==================================================

      return res.status(201).json({
        status: true,

        message: "Phase 6 payment details created successfully",

        data: paymentResult.length > 0 ? paymentResult[0] : null,
      });
    } catch (error) {
      // ==================================================
      // ERROR
      // ==================================================

      console.error("CREATE PHASE 6 PAYMENT ERROR:", error);

      // Duplicate entry safety
      if (error.code === "ER_DUP_ENTRY") {
        return res.status(409).json({
          status: false,
          message: "Phase 6 payment details already exist for this case",
        });
      }

      return res.status(500).json({
        status: false,
        message: "Failed to create Phase 6 payment details",
        error: error.message,
      });
    }
  },
);

// ======================================================
// GET - ALL PHASE 6 PAYMENTS FOR LOGGED-IN DSA
// ======================================================
//
// GET
// /api/loan-payment/all
//
// DSA can see ONLY own cases.
//
// ======================================================

router.get(
  "/all",

  authenticateAndAuthorize(),

  async (req, res) => {
    try {
      // ==================================================
      // STEP 1 - GET DSA ID
      // ==================================================

      const dsaId = req.user?.id;

      if (!dsaId) {
        return res.status(401).json({
          status: false,
          message: "DSA authentication information not found",
        });
      }

      // ==================================================
      // STEP 2 - CHECK DSA
      // ==================================================

      const dsaResult = await query(
        `
        SELECT
          id,
          dsa_code,
          name,
          email,
          status,
          referred_by_dsa_id
        FROM dsa_users
        WHERE id = ?
        LIMIT 1
        `,
        [dsaId],
      );

      if (dsaResult.length === 0) {
        return res.status(404).json({
          status: false,
          message: "DSA user not found",
        });
      }

      // ==================================================
      // STEP 3 - CHECK ACTIVE
      // ==================================================

      if (String(dsaResult[0].status).toLowerCase() !== "active") {
        return res.status(403).json({
          status: false,
          message: "DSA account is inactive",
        });
      }

      const isSubDsa = dsaResult[0].referred_by_dsa_id !== null;

      await ensureDsaPayoutSchema();

      // ==================================================
      // STEP 4 - GET OWN PAYMENT DETAILS
      // ==================================================

      const paymentRows = await query(
        `
        SELECT

          /* ============================================
             PAYMENT DETAILS
             ============================================ */

          lcp.id,
          lcp.case_id,
          lcp.payment_option,
          lcp.payment_percentage,
          lcp.loan_amount,
          lcp.payment_amount,
          lcp.sub_dsa_id,
          lcp.sub_dsa_percentage,
          lcp.sub_dsa_amount,
          lcp.dsa_override_percentage,
          lcp.dsa_override_amount,
          lcp.sub_dsa_payout_status,
          lcp.is_dsa_payout_released,
          lcp.dsa_payout_released_at,
          lcp.created_at,
          lcp.updated_at,

          /* ============================================
             LOAN CASE DETAILS
             ============================================ */

          lc.case_number,
          lc.customer_name,
          lc.sanction_amount,
          lc.status AS case_status,
          lc.payout_percentage,

          /* ============================================
             DSA DETAILS
             ============================================ */

          dsa.id AS dsa_id,
          dsa.dsa_code,
          dsa.name AS dsa_name,
          dsa.email AS dsa_email

        FROM loan_case_payments lcp

        INNER JOIN loan_cases lc
          ON lcp.case_id = lc.id
          AND (lc.dsa_id = ? OR lc.sub_dsa_id = ?)

        INNER JOIN dsa_users dsa
          ON lc.dsa_id = dsa.id

        ORDER BY lcp.id DESC
        `,
        [dsaId, dsaId],
      );

      // ==================================================
      // STEP 5 - FORMAT DATA
      // ==================================================

      const payments = paymentRows.map((row) => {
        const isReleased = Number(row.is_dsa_payout_released) === 1;

        if (!isReleased) {
          return {
            dsa: {
              id: row.dsa_id,
              dsa_code: row.dsa_code,
              name: row.dsa_name,
              email: row.dsa_email,
            },
            loan_case: {
              case_id: row.case_id,
              case_number: row.case_number,
              customer_name: row.customer_name,
              sanction_amount: row.sanction_amount,
              status: row.case_status,
            },
            payment: {
              id: row.id,
              is_dsa_payout_released: false,
              payment_option: null,
              payment_percentage: null,
              loan_amount: row.loan_amount,
              payment_amount: null,
              sub_dsa_percentage: null,
              sub_dsa_amount: null,
              sub_dsa_payout_status: row.sub_dsa_payout_status,
              created_at: row.created_at,
              updated_at: row.updated_at,
            },
          };
        }

        // If current user is Sub-DSA, present their specific rate & payout
        const effectivePct = isSubDsa && row.sub_dsa_percentage !== null
          ? row.sub_dsa_percentage
          : (isSubDsa ? null : (row.dsa_override_percentage !== null ? row.dsa_override_percentage : (Number(row.payment_percentage) > 0 ? row.payment_percentage : row.payout_percentage)));

        const effectiveAmount = isSubDsa && row.sub_dsa_amount !== null
          ? row.sub_dsa_amount
          : (isSubDsa ? null : (row.dsa_override_amount !== null ? row.dsa_override_amount : row.payment_amount));

        return {
          dsa: {
            id: row.dsa_id,
            dsa_code: row.dsa_code,
            name: row.dsa_name,
            email: row.dsa_email,
          },

          loan_case: {
            case_id: row.case_id,
            case_number: row.case_number,
            customer_name: row.customer_name,
            sanction_amount: row.sanction_amount,
            status: row.case_status,
          },

          payment: {
            id: row.id,
            is_dsa_payout_released: true,
            payment_option: isSubDsa
              ? (String(row.payment_option || "").includes("48") || String(row.payment_option || "").toUpperCase().includes("SPOT")
                  ? "Spot 48h Settlement"
                  : "Standard 5-Days Settlement")
              : row.payment_option,
            payment_percentage: effectivePct,
            loan_amount: row.loan_amount,
            payment_amount: effectiveAmount,
            sub_dsa_percentage: row.sub_dsa_percentage,
            sub_dsa_amount: row.sub_dsa_amount,
            sub_dsa_payout_status: row.sub_dsa_payout_status,
            created_at: row.created_at,
            updated_at: row.updated_at,
          },
        };
      });

      // ==================================================
      // STEP 6 - SUCCESS
      // ==================================================

      return res.status(200).json({
        status: true,

        message: "DSA Phase 6 payment details fetched successfully",

        total_payments: payments.length,

        data: payments,
      });
    } catch (error) {
      // ==================================================
      // ERROR
      // ==================================================

      console.error("GET DSA PHASE 6 PAYMENTS ERROR:", error);

      return res.status(500).json({
        status: false,
        message: "Failed to get DSA Phase 6 payment details",
        error: error.message,
      });
    }
  },
);

// ======================================================
// GET - ALL PHASE 6 PAYMENTS FOR ADMIN
// ======================================================
//
// GET
// /api/loan-payment/admin/all
//
// Admin can see ALL DSA payment details.
//
// ======================================================

router.get(
  "/admin/all",

  authenticateAndAuthorize(),

  async (req, res) => {
    try {
      // ==================================================
      // STEP 1 - CHECK AUTHENTICATION
      // ==================================================

      const user = req.user;

      if (!user) {
        return res.status(401).json({
          status: false,
          message: "Authentication information not found",
        });
      }

      // ==================================================
      // STEP 2 - CHECK ADMIN ROLE
      // ==================================================

      const userRole = String(
        user.role || user.user_role || user.user_type || "",
      ).toLowerCase();

      if (userRole !== "admin") {
        return res.status(403).json({
          status: false,
          message: "Only admin can access all DSA payment details",
        });
      }

      // ==================================================
      // STEP 3 - GET ALL PAYMENTS
      // ==================================================

      const paymentRows = await query(
        `
        SELECT

          /* ============================================
             PAYMENT DETAILS
             ============================================ */

          lcp.id,
          lcp.case_id,
          lcp.payment_option,
          lcp.payment_percentage,
          lcp.loan_amount,
          lcp.payment_amount,
          lcp.corporate_rate,
          lcp.corporate_amount,
          lcp.corporate_received_amount,
          lcp.admin_profit,
          lcp.corporate_payment_status,
          lcp.corporate_received_at,
          lcp.sub_dsa_id,
          lcp.sub_dsa_percentage,
          lcp.sub_dsa_amount,
          lcp.dsa_override_percentage,
          lcp.dsa_override_amount,
          lcp.sub_dsa_payout_status,
          lcp.created_at,
          lcp.updated_at,

          /* ============================================
             LOAN CASE DETAILS
             ============================================ */

          lc.case_number,
          lc.customer_name,
          lc.sanction_amount,
          lc.payout_percentage AS slab_percentage,
          lc.status AS case_status,
          lc.payout_percentage,
          lc.dsa_id,
          lc.company_id,

          /* ============================================
             COMPANY DETAILS
             ============================================ */

          c.company_name,

          /* ============================================
             DSA DETAILS
             ============================================ */

          dsa.dsa_code,
          dsa.name AS dsa_name,
          dsa.email AS dsa_email,
          dsa.status AS dsa_status,

          /* ============================================
             SUB-DSA DETAILS
             ============================================ */
          sub_dsa.dsa_code AS sub_dsa_code,
          sub_dsa.name AS sub_dsa_name,
          sub_dsa.mobile AS sub_dsa_mobile,
          sub_dsa.email AS sub_dsa_email

        FROM loan_case_payments lcp

        INNER JOIN loan_cases lc
          ON lcp.case_id = lc.id

        LEFT JOIN companies c
          ON lc.company_id = c.id

        INNER JOIN dsa_users dsa
          ON lc.dsa_id = dsa.id

        LEFT JOIN dsa_users sub_dsa
          ON lc.sub_dsa_id = sub_dsa.id

        ORDER BY lcp.id DESC
        `,
      );

      // ==================================================
      // STEP 4 - FORMAT DATA
      // ==================================================

      const payments = paymentRows.map((row) => {
        return {
          dsa: {
            id: row.dsa_id,
            dsa_code: row.dsa_code,
            name: row.dsa_name,
            email: row.dsa_email,
            status: row.dsa_status,
          },

          sub_dsa: row.sub_dsa_id
            ? {
                id: row.sub_dsa_id,
                dsa_code: row.sub_dsa_code,
                name: row.sub_dsa_name,
                mobile: row.sub_dsa_mobile,
                email: row.sub_dsa_email,
              }
            : null,

          company: {
            id: row.company_id,
            company_name: row.company_name,
          },

          loan_case: {
            case_id: row.case_id,
            case_number: row.case_number,
            customer_name: row.customer_name,
            sanction_amount: row.sanction_amount,
            status: row.case_status,
          },

          payment: {
            id: row.id,
            payment_option: row.payment_option,
            payment_percentage: row.payment_percentage,
            loan_amount: row.loan_amount,
            payment_amount: row.payment_amount,
            corporate_rate: row.corporate_rate,
            corporate_amount: row.corporate_amount,
            corporate_received_amount: row.corporate_received_amount,
            admin_profit: row.admin_profit,
            corporate_payment_status: row.corporate_payment_status,
            corporate_received_at: row.corporate_received_at,
            sub_dsa_id: row.sub_dsa_id || null,
            sub_dsa_percentage: row.sub_dsa_percentage !== null ? Number(row.sub_dsa_percentage) : null,
            sub_dsa_amount: row.sub_dsa_amount !== null ? Number(row.sub_dsa_amount) : null,
            dsa_override_percentage: row.dsa_override_percentage !== null ? Number(row.dsa_override_percentage) : null,
            dsa_override_amount: row.dsa_override_amount !== null ? Number(row.dsa_override_amount) : null,
            sub_dsa_payout_status: row.sub_dsa_payout_status || "PENDING",
            created_at: row.created_at,
            updated_at: row.updated_at,
          },
        };
      });

      // ==================================================
      // STEP 5 - SUCCESS
      // ==================================================

      return res.status(200).json({
        status: true,

        message: "All DSA Phase 6 payment details fetched successfully",

        total_payments: payments.length,

        data: payments,
      });
    } catch (error) {
      // ==================================================
      // ERROR
      // ==================================================

      console.error("ADMIN GET ALL PHASE 6 PAYMENTS ERROR:", error);

      return res.status(500).json({
        status: false,
        message: "Failed to get all DSA Phase 6 payment details",
        error: error.message,
      });
    }
  },
);

// ======================================================
// PUT - UPDATE CORPORATE RATE & SETTLEMENT STATUS (ADMIN)
// ======================================================
//
// PUT /api/loan-payment/admin/corporate-rate/:case_id
//
// Body:
// {
//   "corporate_rate": 1.25,
//   "corporate_payment_status": "PENDING" | "RECEIVED",
//   "corporate_received_at": "2026-09-28" (optional)
// }
// ======================================================

router.put(
  "/admin/corporate-rate/:case_id",
  authenticateAndAuthorize(),
  async (req, res) => {
    try {
      const user = req.user;
      if (!user) {
        return res.status(401).json({
          status: false,
          message: "Authentication information not found",
        });
      }

      const userRole = String(
        user.role || user.user_role || user.user_type || "",
      ).toLowerCase();

      if (userRole !== "admin") {
        return res.status(403).json({
          status: false,
          message: "Only admin can set or update corporate rates",
        });
      }

      const { case_id } = req.params;
      const { corporate_rate, corporate_payment_status, corporate_received_at } = req.body;

      if (!case_id || !/^\d+$/.test(case_id)) {
        return res.status(400).json({
          status: false,
          message: "Valid case_id is required",
        });
      }

      const rateNum = Number(corporate_rate);
      if (corporate_rate !== undefined && corporate_rate !== null && corporate_rate !== "" && (isNaN(rateNum) || rateNum < 0 || rateNum > 100)) {
        return res.status(400).json({
          status: false,
          message: "Corporate rate must be a valid percentage between 0 and 100",
        });
      }

      // Check loan case
      const caseRows = await query(
        `SELECT id, case_number, customer_name, sanction_amount, company_id FROM loan_cases WHERE id = ? LIMIT 1`,
        [case_id]
      );

      if (caseRows.length === 0) {
        return res.status(404).json({
          status: false,
          message: "Loan case not found",
        });
      }

      const loanCase = caseRows[0];

      // Check if payment row exists
      const paymentRows = await query(
        `SELECT * FROM loan_case_payments WHERE case_id = ? LIMIT 1`,
        [case_id]
      );

      let loanAmount = paymentRows.length > 0
        ? Number(paymentRows[0].loan_amount)
        : Number(loanCase.sanction_amount || 0);

      let dsaPaymentAmount = paymentRows.length > 0 && paymentRows[0].payment_amount !== null && paymentRows[0].payment_amount !== undefined
        ? Number(paymentRows[0].payment_amount)
        : 0;

      let corpAmount = null;
      let profit = null;

      if (corporate_rate !== undefined && corporate_rate !== null && corporate_rate !== "") {
        corpAmount = Math.round(((loanAmount * rateNum) / 100) * 100) / 100;
        profit = Math.round((corpAmount - dsaPaymentAmount) * 100) / 100;
      }

      const statusVal = corporate_payment_status === "RECEIVED" ? "RECEIVED" : "PENDING";
      const receivedAtVal = statusVal === "RECEIVED"
        ? (corporate_received_at || new Date().toISOString().slice(0, 10))
        : null;

      if (paymentRows.length > 0) {
        // UPDATE existing payment
        await query(
          `UPDATE loan_case_payments
           SET corporate_rate = ?,
               corporate_amount = ?,
               admin_profit = ?,
               corporate_payment_status = ?,
               corporate_received_at = ?,
               updated_at = NOW()
           WHERE case_id = ?`,
          [
            corporate_rate !== undefined && corporate_rate !== "" ? rateNum : paymentRows[0].corporate_rate,
            corpAmount !== null ? corpAmount : paymentRows[0].corporate_amount,
            profit !== null ? profit : paymentRows[0].admin_profit,
            statusVal,
            receivedAtVal,
            case_id,
          ]
        );
      } else {
        // Create initial payment record if it doesn't exist yet
        await query(
          `INSERT INTO loan_case_payments (
             case_id,
             payment_option,
             payment_percentage,
             loan_amount,
             payment_amount,
             corporate_rate,
             corporate_amount,
             admin_profit,
             corporate_payment_status,
             corporate_received_at
           ) VALUES (?, 'SPOT_48_HOURS', 0.85, ?, ?, ?, ?, ?, ?, ?)`,
          [
            case_id,
            loanAmount,
            dsaPaymentAmount,
            rateNum,
            corpAmount,
            profit,
            statusVal,
            receivedAtVal,
          ]
        );
      }

      // Fetch fresh payment data
      const updatedPaymentRows = await query(
        `SELECT lcp.*, c.company_name, lc.case_number, lc.customer_name
         FROM loan_case_payments lcp
         INNER JOIN loan_cases lc ON lcp.case_id = lc.id
         LEFT JOIN companies c ON lc.company_id = c.id
         WHERE lcp.case_id = ? LIMIT 1`,
        [case_id]
      );

      // Socket.io refresh
      const io = req.app.get("io");
      if (io) {
        io.to("admin").emit("dashboardUpdated", {
          type: "corporateRateUpdated",
          caseId: Number(case_id),
        });
      }

      return res.status(200).json({
        status: true,
        message: "Corporate rate and settlement status updated successfully",
        data: updatedPaymentRows[0] || null,
      });
    } catch (error) {
      console.error("UPDATE CORPORATE RATE ERROR:", error);
      return res.status(500).json({
        status: false,
        message: "Failed to update corporate rate",
        error: error.message,
      });
    }
  }
);

// ======================================================
// EXPORT
// ======================================================

// =========================================================================
// SHARED HELPER: Ensure loan_case_payments row exists & compute payout split
// =========================================================================
async function ensurePaymentRowForCase(caseId, corporateRateOverride = null) {
  await ensureDsaPayoutSchema();
  let paymentRows = await query(
    "SELECT * FROM loan_case_payments WHERE case_id = ? LIMIT 1",
    [caseId]
  );

  if (paymentRows.length > 0) {
    return paymentRows[0];
  }

  const caseRows = await query(
    "SELECT * FROM loan_cases WHERE id = ? LIMIT 1",
    [caseId]
  );
  if (caseRows.length === 0) {
    return null;
  }

  const lc = caseRows[0];
  const disbRows = await query(
    "SELECT disbursement_amount FROM loan_case_disbursements WHERE case_id = ? LIMIT 1",
    [caseId]
  );
  const disbAmt =
    disbRows.length > 0 && Number(disbRows[0].disbursement_amount) > 0
      ? Number(disbRows[0].disbursement_amount)
      : Number(lc.sanction_amount || 0);

  const dsaRate = lc.payout_percentage ? Number(lc.payout_percentage) : 0;
  const dsaPayout = Math.round(((disbAmt * dsaRate) / 100) * 100) / 100;

  let rate =
    corporateRateOverride !== undefined && corporateRateOverride !== null
      ? Number(corporateRateOverride)
      : null;

  if (rate === null && lc.bank_id && lc.product_id) {
    try {
      const bRows = await query(
        "SELECT payout_percentage FROM bank_product_payout_options WHERE bank_id = ? AND product_id = ? ORDER BY id DESC LIMIT 1",
        [lc.bank_id, lc.product_id]
      );
      if (bRows.length > 0 && Number(bRows[0].payout_percentage) > 0) {
        rate = Math.round(((Number(bRows[0].payout_percentage) * 95) / 100) * 10000) / 10000;
      }
    } catch (e) {}
  }

  const corpAmt = rate !== null ? Math.round(((disbAmt * rate) / 100) * 100) / 100 : null;
  const netRev = corpAmt !== null ? Math.round((corpAmt - dsaPayout) * 100) / 100 : null;

  let subDsaPct = null;
  let subDsaAmt = null;
  let overridePct = null;
  let overrideAmt = null;

  if (lc.sub_dsa_id && lc.bank_id && lc.product_id) {
    try {
      const subRows = await query(
        "SELECT payout_percentage FROM dsa_product_payout_rates WHERE dsa_id = ? AND bank_id = ? AND product_id = ? LIMIT 1",
        [lc.sub_dsa_id, lc.bank_id, lc.product_id]
      );
      if (subRows.length > 0 && Number(subRows[0].payout_percentage) > 0) {
        subDsaPct = Number(subRows[0].payout_percentage);
        subDsaAmt = Math.round(((disbAmt * subDsaPct) / 100) * 100) / 100;
        overridePct = Math.max(0, Math.round((dsaRate - subDsaPct) * 100) / 100);
        overrideAmt = Math.max(0, Math.round((dsaPayout - subDsaAmt) * 100) / 100);
      }
    } catch (e) {}
  }

  await query(
    `INSERT INTO loan_case_payments (
      case_id, payment_option, payment_percentage, loan_amount, payment_amount,
      sub_dsa_id, sub_dsa_percentage, sub_dsa_amount, dsa_override_percentage, dsa_override_amount, sub_dsa_payout_status,
      corporate_rate, corporate_amount, admin_profit, corporate_received_amount, corporate_payment_status
    ) VALUES (?, 'CUSTOM_RATE', ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, 0.00, 'PENDING')`,
    [
      caseId,
      dsaRate,
      disbAmt,
      dsaPayout,
      lc.sub_dsa_id || null,
      subDsaPct,
      subDsaAmt,
      overridePct,
      overrideAmt,
      rate,
      corpAmt,
      netRev,
    ]
  );

  paymentRows = await query(
    "SELECT * FROM loan_case_payments WHERE case_id = ? LIMIT 1",
    [caseId]
  );
  return paymentRows[0] || null;
}

function resolveDsaSplitForUpdatedPayout(paymentRow, newDsaPayout) {
  const hasSubDsa = Boolean(paymentRow?.sub_dsa_id);
  const subDsaAmt =
    hasSubDsa && paymentRow.sub_dsa_amount !== null && paymentRow.sub_dsa_amount !== undefined
      ? Number(paymentRow.sub_dsa_amount)
      : null;

  const dsaOverrideAmount =
    hasSubDsa && subDsaAmt !== null
      ? Math.max(0, Math.round((newDsaPayout - subDsaAmt) * 100) / 100)
      : paymentRow?.dsa_override_amount ?? null;

  return { dsaOverrideAmount };
}

async function emitCasePaymentUpdates(req, caseId, payloadType = "paymentUpdated") {
  const io = req.app.get("io");
  if (!io) return;

  io.to("admin").emit("dashboardUpdated", { type: payloadType, caseId: Number(caseId) });
  try {
    const cRows = await query("SELECT dsa_id, sub_dsa_id FROM loan_cases WHERE id = ? LIMIT 1", [caseId]);
    if (cRows.length > 0) {
      if (cRows[0].dsa_id) {
        io.to(`dsa_${cRows[0].dsa_id}`).emit("dashboardUpdated", { type: payloadType, caseId: Number(caseId) });
      }
      if (cRows[0].sub_dsa_id) {
        io.to(`dsa_${cRows[0].sub_dsa_id}`).emit("dashboardUpdated", { type: payloadType, caseId: Number(caseId) });
      }
    }
  } catch (e) {}
}

// =========================================================================
// 7B. UPDATE DSA PAYOUT AMOUNT (Admin Editable Payout)
// PUT /api/loan-payment/admin/dsa-payout/:case_id
// =========================================================================
router.put(
  "/admin/dsa-payout/:case_id",
  authenticateAndAuthorize("admin"),
  async (req, res) => {
    try {
      const { case_id } = req.params;
      const { dsa_payout_amount } = req.body;

      if (!case_id || !/^\d+$/.test(String(case_id))) {
        return res.status(400).json({ status: false, message: "Valid case_id is required" });
      }

      const parsedPayout = Number(dsa_payout_amount);
      if (
        dsa_payout_amount === undefined ||
        dsa_payout_amount === null ||
        dsa_payout_amount === "" ||
        isNaN(parsedPayout) ||
        !Number.isFinite(parsedPayout) ||
        parsedPayout < 0
      ) {
        return res.status(400).json({
          status: false,
          message: "DSA payout amount must be a valid non-negative number",
        });
      }

      const p = await ensurePaymentRowForCase(Number(case_id));
      if (!p) {
        return res.status(404).json({ status: false, message: "Loan case not found" });
      }

      const prevPayout =
        p.payment_amount !== null && p.payment_amount !== undefined ? Number(p.payment_amount) : 0;
      const newDsaPayout = Math.round(parsedPayout * 100) / 100;
      const loanAmount = Number(p.loan_amount || 0);

      let expectedTotal =
        p.corporate_amount !== null && p.corporate_amount !== undefined
          ? Number(p.corporate_amount)
          : null;
      if (
        (expectedTotal === null || expectedTotal <= 0) &&
        p.corporate_rate !== null &&
        p.corporate_rate !== undefined &&
        loanAmount > 0
      ) {
        expectedTotal = Math.round(((loanAmount * Number(p.corporate_rate)) / 100) * 100) / 100;
      }

      const adminProfit =
        expectedTotal !== null
          ? Math.round((expectedTotal - newDsaPayout) * 100) / 100
          : p.admin_profit;

      const { dsaOverrideAmount } = resolveDsaSplitForUpdatedPayout(p, newDsaPayout);

      await query(
        `UPDATE loan_case_payments
         SET payment_amount = ?,
             admin_profit = ?,
             dsa_override_amount = ?,
             corporate_amount = ?,
             is_dsa_payout_released = 1,
             dsa_payout_released_at = COALESCE(dsa_payout_released_at, NOW()),
             updated_at = NOW()
         WHERE case_id = ?`,
        [
          newDsaPayout,
          adminProfit,
          dsaOverrideAmount,
          expectedTotal !== null ? expectedTotal : p.corporate_amount,
          Number(case_id),
        ]
      );

      await emitCasePaymentUpdates(req, case_id, "dsaPayoutUpdated");

      logAuditAction({
        req,
        actionType: "DSA_PAYOUT_UPDATED",
        module: "Settlements & Ledger",
        entityId: `CASE-${case_id}`,
        entityName: `Case #${case_id}`,
        summary: `Updated & released DSA Payout Amount for Case #${case_id} to ₹${newDsaPayout}.`,
        details: `Net Profit Spread updated to ${adminProfit !== null ? `₹${adminProfit}` : "—"}`,
        previousValue: `₹${prevPayout}`,
        newValue: `₹${newDsaPayout}`,
      });

      return res.status(200).json({
        status: true,
        message: "DSA payout amount saved & released to DSA successfully.",
        data: {
          case_id: Number(case_id),
          payment_amount: newDsaPayout,
          admin_profit: adminProfit,
          dsa_override_amount: dsaOverrideAmount,
          corporate_amount: expectedTotal !== null ? expectedTotal : p.corporate_amount,
          is_dsa_payout_released: true,
        },
      });
    } catch (err) {
      console.error("UPDATE DSA PAYOUT ERROR:", err);
      return res.status(500).json({ status: false, message: err.message });
    }
  }
);

// =========================================================================
// 7C. UPDATE EXPECTED CORPORATE INFLOW AMOUNT (Admin Editable Expected Inflow)
// PUT /api/loan-payment/admin/expected-inflow/:case_id
// =========================================================================
router.put(
  "/admin/expected-inflow/:case_id",
  authenticateAndAuthorize("admin"),
  async (req, res) => {
    try {
      const { case_id } = req.params;
      const { expected_inflow_amount } = req.body;

      if (!case_id || !/^\d+$/.test(String(case_id))) {
        return res.status(400).json({ status: false, message: "Valid case_id is required" });
      }

      const parsedExpected = Number(expected_inflow_amount);
      if (
        expected_inflow_amount === undefined ||
        expected_inflow_amount === null ||
        expected_inflow_amount === "" ||
        isNaN(parsedExpected) ||
        !Number.isFinite(parsedExpected) ||
        parsedExpected < 0
      ) {
        return res.status(400).json({
          status: false,
          message: "Expected inflow amount must be a valid non-negative number",
        });
      }

      const p = await ensurePaymentRowForCase(Number(case_id));
      if (!p) {
        return res.status(404).json({ status: false, message: "Loan case not found" });
      }

      const prevExpected =
        p.corporate_amount !== null && p.corporate_amount !== undefined
          ? Number(p.corporate_amount)
          : 0;
      const newExpectedInflow = Math.round(parsedExpected * 100) / 100;
      const loanAmount = Number(p.loan_amount || 0);

      const newCorporateRate =
        loanAmount > 0
          ? Math.round(((newExpectedInflow / loanAmount) * 100) * 10000) / 10000
          : p.corporate_rate;

      const dsaPayout =
        p.payment_amount !== null && p.payment_amount !== undefined
          ? Number(p.payment_amount)
          : 0;

      const adminProfit = Math.round((newExpectedInflow - dsaPayout) * 100) / 100;
      const currentReceived = Number(p.corporate_received_amount || 0);

      let newStatus = "PENDING";
      if (currentReceived >= newExpectedInflow && newExpectedInflow > 0) {
        newStatus = "RECEIVED";
      } else if (currentReceived > 0) {
        newStatus = "PARTIAL";
      }

      await query(
        `UPDATE loan_case_payments
         SET corporate_amount = ?,
             corporate_rate = ?,
             admin_profit = ?,
             corporate_payment_status = ?,
             updated_at = NOW()
         WHERE case_id = ?`,
        [newExpectedInflow, newCorporateRate, adminProfit, newStatus, Number(case_id)]
      );

      await emitCasePaymentUpdates(req, case_id, "expectedInflowUpdated");

      logAuditAction({
        req,
        actionType: "EXPECTED_INFLOW_UPDATED",
        module: "Settlements & Ledger",
        entityId: `CASE-${case_id}`,
        entityName: `Case #${case_id}`,
        summary: `Updated Expected Corporate Inflow for Case #${case_id} to ₹${newExpectedInflow}.`,
        details: `Effective Corporate Rate: ${newCorporateRate !== null ? `${newCorporateRate}%` : "—"} • Net Profit: ₹${adminProfit}`,
        previousValue: `₹${prevExpected}`,
        newValue: `₹${newExpectedInflow}`,
      });

      return res.status(200).json({
        status: true,
        message: "Expected inflow amount updated successfully.",
        data: {
          case_id: Number(case_id),
          corporate_amount: newExpectedInflow,
          corporate_rate: newCorporateRate,
          admin_profit: adminProfit,
          corporate_payment_status: newStatus,
        },
      });
    } catch (err) {
      console.error("UPDATE EXPECTED INFLOW ERROR:", err);
      return res.status(500).json({ status: false, message: err.message });
    }
  }
);

// =========================================================================
// 8. RECORD CORPORATE INFLOW TRANCHE & UPDATE RECOVERY
// POST /api/loan-payment/record-corporate-inflow
// =========================================================================
router.post(
  "/record-corporate-inflow",
  authenticateAndAuthorize("admin"),
  async (req, res) => {
    try {
      const {
        case_id,
        received_amount,
        corporate_received_at,
        corporate_rate,
        dsa_payout_amount,
        release_dsa_payout = false,
        payment_mode = "Direct Bank Transfer",
        utr_number,
        note,
        mode = "add", // "add" to add tranche, "set_total" to set total received
      } = req.body;

      if (!case_id) {
        return res.status(400).json({ status: false, message: "case_id is required" });
      }

      const p = await ensurePaymentRowForCase(case_id, corporate_rate);
      if (!p) {
        return res.status(404).json({ status: false, message: "Loan case not found" });
      }

      const incomingAmount = parseFloat(received_amount);
      if (isNaN(incomingAmount) || incomingAmount < 0) {
        return res.status(400).json({ status: false, message: "Valid received amount is required" });
      }

      const hasEditedDsaPayout =
        dsa_payout_amount !== undefined &&
        dsa_payout_amount !== null &&
        dsa_payout_amount !== "";

      let effectiveDsaPayout =
        p.payment_amount !== null && p.payment_amount !== undefined
          ? Number(p.payment_amount)
          : 0;

      if (hasEditedDsaPayout) {
        const parsedDsaPayout = Number(dsa_payout_amount);
        if (isNaN(parsedDsaPayout) || !Number.isFinite(parsedDsaPayout) || parsedDsaPayout < 0) {
          return res.status(400).json({
            status: false,
            message: "DSA payout amount must be a valid non-negative number",
          });
        }
        effectiveDsaPayout = Math.round(parsedDsaPayout * 100) / 100;
      }

      // Check if corporate rate was updated
      let effectiveRate = p.corporate_rate !== null ? Number(p.corporate_rate) : null;
      if (corporate_rate !== undefined && corporate_rate !== null && !isNaN(Number(corporate_rate))) {
        effectiveRate = Number(corporate_rate);
      } else if (effectiveRate === null) {
        // Fallback to loan case payout_percentage
        const lcRows = await query("SELECT payout_percentage FROM loan_cases WHERE id = ? LIMIT 1", [case_id]);
        if (lcRows.length > 0 && lcRows[0].payout_percentage !== null) {
          effectiveRate = Number(lcRows[0].payout_percentage);
        }
      }

      let expectedTotal = p.corporate_amount !== null ? Number(p.corporate_amount) : 0;
      let adminProfit = p.admin_profit !== null ? Number(p.admin_profit) : 0;
      const loanAmount = Number(p.loan_amount || 0);

      if (
        effectiveRate !== null &&
        loanAmount > 0 &&
        (p.corporate_amount === null || p.corporate_amount === undefined || corporate_rate !== undefined)
      ) {
        expectedTotal = Math.round(((loanAmount * effectiveRate) / 100) * 100) / 100;
        adminProfit = Math.round((expectedTotal - effectiveDsaPayout) * 100) / 100;
      } else if (hasEditedDsaPayout && (expectedTotal > 0 || p.corporate_amount !== null)) {
        adminProfit = Math.round((expectedTotal - effectiveDsaPayout) * 100) / 100;
      }

      const { dsaOverrideAmount } = hasEditedDsaPayout
        ? resolveDsaSplitForUpdatedPayout(p, effectiveDsaPayout)
        : { dsaOverrideAmount: p.dsa_override_amount };

      const receivedDate = corporate_received_at || new Date().toISOString().slice(0, 10);

      // Record individual entry into loan_case_corporate_inflows
      if (mode === "set_total") {
        // Clear past inflows and insert single reconciled entry
        await query("DELETE FROM loan_case_corporate_inflows WHERE case_id = ?", [case_id]);
        if (incomingAmount > 0) {
          await query(
            `INSERT INTO loan_case_corporate_inflows (case_id, amount, payment_date, payment_mode, utr_number, note)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [
              case_id,
              incomingAmount,
              receivedDate,
              payment_mode || "Direct Bank Transfer",
              utr_number || "—",
              note || "Reconciled Total",
            ]
          );
        }
      } else if (incomingAmount > 0) {
        // First check if there's an existing corporate_received_amount in loan_case_payments with no rows in table
        const existingInflowRows = await query(
          "SELECT id FROM loan_case_corporate_inflows WHERE case_id = ? LIMIT 1",
          [case_id]
        );
        const currentDbReceived = parseFloat(p.corporate_received_amount || 0);
        if (existingInflowRows.length === 0 && currentDbReceived > 0) {
          // Backfill previous total as first tranche
          await query(
            `INSERT INTO loan_case_corporate_inflows (case_id, amount, payment_date, payment_mode, utr_number, note)
             VALUES (?, ?, ?, 'Direct Bank Transfer', '—', 'Initial Payment')`,
            [
              case_id,
              currentDbReceived,
              p.corporate_received_at || receivedDate,
            ]
          );
        }

        // Insert new tranche
        await query(
          `INSERT INTO loan_case_corporate_inflows (case_id, amount, payment_date, payment_mode, utr_number, note)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [
            case_id,
            incomingAmount,
            receivedDate,
            payment_mode || "Direct Bank Transfer",
            utr_number || "—",
            note || "Payment Received",
          ]
        );
      }

      // Re-sum all inflows from loan_case_corporate_inflows for 100% accuracy
      const sumResult = await query(
        `SELECT COALESCE(SUM(amount), 0) AS total_inflow
         FROM loan_case_corporate_inflows
         WHERE case_id = ?`,
        [case_id]
      );

      const newTotalReceived = Math.round(parseFloat(sumResult[0]?.total_inflow || 0) * 100) / 100;

      let newStatus = "PENDING";
      if (newTotalReceived >= expectedTotal && expectedTotal > 0) {
        newStatus = "RECEIVED";
      } else if (newTotalReceived > 0) {
        newStatus = "PARTIAL";
      }

      const shouldReleaseDsaPayout = Boolean(
        hasEditedDsaPayout || release_dsa_payout || Number(p.is_dsa_payout_released) === 1
      );

      await query(
        `UPDATE loan_case_payments
         SET payment_amount = ?,
             dsa_override_amount = ?,
             corporate_rate = ?,
             corporate_amount = ?,
             admin_profit = ?,
             corporate_received_amount = ?,
             corporate_payment_status = ?,
             corporate_received_at = ?,
             is_dsa_payout_released = ?,
             dsa_payout_released_at = CASE WHEN ? = 1 THEN COALESCE(dsa_payout_released_at, NOW()) ELSE dsa_payout_released_at END,
             updated_at = NOW()
         WHERE case_id = ?`,
        [
          effectiveDsaPayout,
          dsaOverrideAmount,
          effectiveRate,
          expectedTotal,
          adminProfit,
          newTotalReceived,
          newStatus,
          receivedDate,
          shouldReleaseDsaPayout ? 1 : 0,
          shouldReleaseDsaPayout ? 1 : 0,
          case_id,
        ]
      );

      const recoveryBalance = Math.max(0, Math.round((expectedTotal - newTotalReceived) * 100) / 100);

      // Emit live dashboard refresh
      await emitCasePaymentUpdates(req, case_id, "paymentUpdated");

      // Non-blocking Audit Log
      const prevDsaPayout =
        p.payment_amount !== null && p.payment_amount !== undefined ? Number(p.payment_amount) : 0;
      const dsaChanged = hasEditedDsaPayout && effectiveDsaPayout !== prevDsaPayout;
      logAuditAction({
        req,
        actionType: incomingAmount > 0 ? "INFLOW_RECORDED" : "DSA_PAYOUT_UPDATED",
        module: "Settlements & Ledger",
        entityId: `CASE-${case_id}`,
        entityName: `Case #${case_id}`,
        summary:
          incomingAmount > 0
            ? `Recorded corporate inflow of ₹${incomingAmount} for Case #${case_id}.${dsaChanged ? ` DSA Payout updated to ₹${effectiveDsaPayout}.` : ""}`
            : `Updated DSA Payout Amount for Case #${case_id} to ₹${effectiveDsaPayout}.`,
        details: `Channel: ${payment_mode || "Direct Bank Transfer"} • UTR: ${utr_number || "—"} • DSA Payout: ₹${effectiveDsaPayout} • Remaining Balance: ₹${recoveryBalance}`,
        previousValue: p.corporate_received_amount ? `₹${p.corporate_received_amount}` : "₹0.00",
        newValue: `₹${newTotalReceived}`,
      });

      return res.status(200).json({
        status: true,
        message: "Corporate inflow recorded successfully.",
        data: {
          payment_amount: effectiveDsaPayout,
          dsa_override_amount: dsaOverrideAmount,
          corporate_rate: effectiveRate,
          corporate_amount: expectedTotal,
          corporate_received_amount: newTotalReceived,
          recovery_balance: recoveryBalance,
          corporate_payment_status: newStatus,
          corporate_received_at: receivedDate,
          admin_profit: adminProfit,
          is_dsa_payout_released: shouldReleaseDsaPayout,
        },
      });
    } catch (err) {
      console.error("RECORD CORPORATE INFLOW ERROR:", err);
      return res.status(500).json({ status: false, message: err.message });
    }
  }
);

// =========================================================================
// 9. GET CORPORATE INFLOWS FOR A CASE
// GET /api/loan-payment/:caseId/corporate-inflows
// =========================================================================
router.get(
  "/:caseId/corporate-inflows",
  authenticateAndAuthorize("admin"),
  async (req, res) => {
    try {
      const caseId = req.params.caseId;
      if (!caseId) {
        return res.status(400).json({ status: false, message: "caseId is required" });
      }

      const rows = await query(
        `SELECT id, case_id, amount, payment_date, payment_mode, utr_number, note, created_at
         FROM loan_case_corporate_inflows
         WHERE case_id = ?
         ORDER BY payment_date ASC, id ASC`,
        [caseId]
      );

      // Backward compatibility: If no rows in table yet, check loan_case_payments
      if (rows.length === 0) {
        const paymentRows = await query(
          `SELECT corporate_received_amount, corporate_received_at
           FROM loan_case_payments
           WHERE case_id = ? LIMIT 1`,
          [caseId]
        );

        if (paymentRows.length > 0 && Number(paymentRows[0].corporate_received_amount) > 0) {
          const recAmt = Number(paymentRows[0].corporate_received_amount);
          const recDate = paymentRows[0].corporate_received_at || new Date().toISOString().slice(0, 10);

          // Auto-backfill to database
          const insertRes = await query(
            `INSERT INTO loan_case_corporate_inflows (case_id, amount, payment_date, payment_mode, utr_number, note)
             VALUES (?, ?, ?, 'Direct Bank Transfer', '—', 'Initial Payment')`,
            [caseId, recAmt, recDate]
          );

          return res.status(200).json({
            status: true,
            data: [
              {
                id: insertRes.insertId,
                case_id: Number(caseId),
                amount: recAmt,
                payment_date: recDate,
                payment_mode: "Direct Bank Transfer",
                utr_number: "—",
                note: "Initial Payment",
              },
            ],
          });
        }
      }

      return res.status(200).json({
        status: true,
        data: rows,
      });
    } catch (err) {
      console.error("GET CORPORATE INFLOWS ERROR:", err);
      return res.status(500).json({ status: false, message: err.message });
    }
  }
);

// =========================================================================
// 10. UPDATE A SPECIFIC CORPORATE INFLOW ENTRY
// PUT /api/loan-payment/corporate-inflow/:id
// =========================================================================
router.put(
  "/corporate-inflow/:id",
  authenticateAndAuthorize("admin"),
  async (req, res) => {
    try {
      const inflowId = req.params.id;
      const { amount, payment_date, payment_mode, utr_number, note } = req.body;

      if (!inflowId) {
        return res.status(400).json({ status: false, message: "inflow id is required" });
      }

      const existingRows = await query(
        "SELECT * FROM loan_case_corporate_inflows WHERE id = ? LIMIT 1",
        [inflowId]
      );

      if (existingRows.length === 0) {
        return res.status(404).json({ status: false, message: "Inflow entry not found" });
      }

      const caseId = existingRows[0].case_id;
      const newAmount = parseFloat(amount);
      if (isNaN(newAmount) || newAmount <= 0) {
        return res.status(400).json({ status: false, message: "Valid positive amount is required" });
      }

      await query(
        `UPDATE loan_case_corporate_inflows
         SET amount = ?,
             payment_date = ?,
             payment_mode = ?,
             utr_number = ?,
             note = ?,
             updated_at = NOW()
         WHERE id = ?`,
        [
          newAmount,
          payment_date || existingRows[0].payment_date,
          payment_mode || existingRows[0].payment_mode,
          utr_number !== undefined ? utr_number : existingRows[0].utr_number,
          note !== undefined ? note : existingRows[0].note,
          inflowId,
        ]
      );

      // Re-sum total for this case
      const sumResult = await query(
        `SELECT COALESCE(SUM(amount), 0) AS total_inflow
         FROM loan_case_corporate_inflows
         WHERE case_id = ?`,
        [caseId]
      );

      const newTotalReceived = Math.round(parseFloat(sumResult[0]?.total_inflow || 0) * 100) / 100;

      // Fetch payment record to update status and remaining balance
      const paymentRows = await query(
        "SELECT * FROM loan_case_payments WHERE case_id = ? LIMIT 1",
        [caseId]
      );

      let expectedTotal = 0;
      if (paymentRows.length > 0) {
        expectedTotal = Number(paymentRows[0].corporate_amount || 0);
      }

      let newStatus = "PENDING";
      if (newTotalReceived >= expectedTotal && expectedTotal > 0) {
        newStatus = "RECEIVED";
      } else if (newTotalReceived > 0) {
        newStatus = "PARTIAL";
      }

      await query(
        `UPDATE loan_case_payments
         SET corporate_received_amount = ?,
             corporate_payment_status = ?,
             updated_at = NOW()
         WHERE case_id = ?`,
        [newTotalReceived, newStatus, caseId]
      );

      // Emit live dashboard refresh
      const io = req.app.get("io");
      if (io) {
        io.to("admin").emit("dashboardUpdated", { type: "paymentUpdated", caseId });
      }

      // Non-blocking Audit Log
      logAuditAction({
        req,
        actionType: "INFLOW_UPDATED",
        module: "Settlements & Ledger",
        entityId: `CASE-${caseId}`,
        entityName: `Case #${caseId}`,
        summary: `Updated corporate payment entry to ₹${newAmount} for Case #${caseId}.`,
        details: `Channel: ${payment_mode || existingRows[0]?.payment_mode} • UTR: ${utr_number !== undefined ? utr_number : existingRows[0]?.utr_number}`,
        previousValue: existingRows[0]?.amount ? `₹${existingRows[0].amount}` : "—",
        newValue: `₹${newAmount}`,
      });

      return res.status(200).json({
        status: true,
        message: "Payment entry updated successfully",
        data: {
          case_id: caseId,
          corporate_received_amount: newTotalReceived,
          corporate_payment_status: newStatus,
        },
      });
    } catch (err) {
      console.error("UPDATE CORPORATE INFLOW ERROR:", err);
      return res.status(500).json({ status: false, message: err.message });
    }
  }
);

// =========================================================================
// 11. DELETE A SPECIFIC CORPORATE INFLOW ENTRY
// DELETE /api/loan-payment/corporate-inflow/:id
// =========================================================================
router.delete(
  "/corporate-inflow/:id",
  authenticateAndAuthorize("admin"),
  async (req, res) => {
    try {
      const inflowId = req.params.id;

      if (!inflowId) {
        return res.status(400).json({ status: false, message: "inflow id is required" });
      }

      const existingRows = await query(
        "SELECT * FROM loan_case_corporate_inflows WHERE id = ? LIMIT 1",
        [inflowId]
      );

      if (existingRows.length === 0) {
        return res.status(404).json({ status: false, message: "Inflow entry not found" });
      }

      const caseId = existingRows[0].case_id;

      await query("DELETE FROM loan_case_corporate_inflows WHERE id = ?", [inflowId]);

      // Re-sum total for this case
      const sumResult = await query(
        `SELECT COALESCE(SUM(amount), 0) AS total_inflow
         FROM loan_case_corporate_inflows
         WHERE case_id = ?`,
        [caseId]
      );

      const newTotalReceived = Math.round(parseFloat(sumResult[0]?.total_inflow || 0) * 100) / 100;

      // Fetch payment record to update status and remaining balance
      const paymentRows = await query(
        "SELECT * FROM loan_case_payments WHERE case_id = ? LIMIT 1",
        [caseId]
      );

      let expectedTotal = 0;
      if (paymentRows.length > 0) {
        expectedTotal = Number(paymentRows[0].corporate_amount || 0);
      }

      let newStatus = "PENDING";
      if (newTotalReceived >= expectedTotal && expectedTotal > 0) {
        newStatus = "RECEIVED";
      } else if (newTotalReceived > 0) {
        newStatus = "PARTIAL";
      }

      await query(
        `UPDATE loan_case_payments
         SET corporate_received_amount = ?,
             corporate_payment_status = ?,
             updated_at = NOW()
         WHERE case_id = ?`,
        [newTotalReceived, newStatus, caseId]
      );

      // Emit live dashboard refresh
      const io = req.app.get("io");
      if (io) {
        io.to("admin").emit("dashboardUpdated", { type: "paymentUpdated", caseId });
      }

      return res.status(200).json({
        status: true,
        message: "Payment entry deleted successfully",
        data: {
          case_id: caseId,
          corporate_received_amount: newTotalReceived,
          corporate_payment_status: newStatus,
        },
      });
    } catch (err) {
      console.error("DELETE CORPORATE INFLOW ERROR:", err);
      return res.status(500).json({ status: false, message: err.message });
    }
  }
);

module.exports = router;
