const db = require("../db");
const authenticateAndAuthorize = require("./authMiddleware");
const {
  ensurePayoutManagementSchema,
  PAYOUT_PERMISSIONS,
} = require("../utils/ensurePayoutManagementSchema");

function queryAsync(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.query(sql, params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows);
    });
  });
}

/**
 * Resolves effective payout permissions for a request's authenticated user.
 * Maintains backward compatibility where "admin" role retains full access unless
 * explicitly overridden in payout_role_permissions, while rejecting DSA/unauthorized users.
 */
async function resolveUserPermissions(user) {
  await ensurePayoutManagementSchema();
  const rawRole = String(user?.role || user?.user_role || user?.user_type || "").trim();
  const normalizedRole = rawRole.toLowerCase();

  // Strictly block DSA portal users from admin payout management endpoints
  if (!normalizedRole || ["dsa", "sub_dsa", "sub-dsa", "corporate dsa", "customer"].includes(normalizedRole)) {
    return new Set();
  }

  const rows = await queryAsync(
    `SELECT permission_key, is_allowed FROM payout_role_permissions WHERE LOWER(role_name) = ?`,
    [normalizedRole]
  );

  const permSet = new Set();

  if (rows.length > 0) {
    for (const row of rows) {
      if (Number(row.is_allowed) === 1) {
        permSet.add(row.permission_key);
      }
    }
  } else if (normalizedRole === "admin" || normalizedRole === "superadmin") {
    for (const perm of PAYOUT_PERMISSIONS) {
      permSet.add(perm);
    }
  }

  return permSet;
}

/**
 * Middleware enforcing JWT auth + one or more granular payout permissions.
 * Pass multiple permissions to require at least one (OR semantics) or pass { requireAll: true }.
 */
function requirePayoutPermission(requiredPermissions = [], options = {}) {
  const requiredList = Array.isArray(requiredPermissions)
    ? requiredPermissions
    : [requiredPermissions].filter(Boolean);
  const { requireAll = false } = options;

  return [
    authenticateAndAuthorize(),
    async (req, res, next) => {
      try {
        const permSet = await resolveUserPermissions(req.user);
        req.payoutPermissions = permSet;

        if (requiredList.length === 0) {
          if (permSet.size === 0) {
            return res.status(403).json({
              status: false,
              message: "Access denied. Payout management privileges required.",
            });
          }
          return next();
        }

        const hasAccess = requireAll
          ? requiredList.every((perm) => permSet.has(perm))
          : requiredList.some((perm) => permSet.has(perm));

        if (!hasAccess) {
          return res.status(403).json({
            status: false,
            message: `Access denied. Missing required permission: ${requiredList.join(
              requireAll ? " & " : " or "
            )}`,
          });
        }

        return next();
      } catch (err) {
        console.error("Payout permission middleware error:", err);
        return res.status(500).json({
          status: false,
          message: "Failed to verify payout permissions",
        });
      }
    },
  ];
}

module.exports = {
  requirePayoutPermission,
  resolveUserPermissions,
};
