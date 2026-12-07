import { currentUser, requireRole } from "./auth.js";
import { db } from "./db.js";

export async function listOrders(req, res) {
  const user = currentUser(req);
  requireRole(user, "staff");
  res.json(await db.query("SELECT * FROM orders WHERE org_id = $1", [user.orgId]));
}

export async function getOrder(req, res) {
  const user = currentUser(req);
  requireRole(user, "staff");
  const rows = await db.query("SELECT * FROM orders WHERE id = $1 AND org_id = $2", [req.params.id, user.orgId]);
  if (rows.length === 0) return res.status(404).end();
  res.json(rows[0]);
}
