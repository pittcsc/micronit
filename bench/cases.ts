/**
 * Local benchmark suite: small pull requests with a known answer.
 *
 * Buggy cases each carry one or more defects that need code outside the hunk
 * to see (a caller, a definition, a sibling handler). Clean cases are correct
 * changes that look suspicious on a shallow read; any finding on them is a
 * false positive. Scoring is deterministic: a finding counts for a bug when it
 * lands in the same file within a few lines of it.
 */
export interface Bug {
  file: string;
  /** Text of the defective line in the head version; the scorer finds its line number. */
  at: string;
  what: string;
}

export interface Case {
  name: string;
  title: string;
  base: Record<string, string>;
  head: Record<string, string>;
  bugs: Bug[];
}

const AUTH_JS = `export function requireRole(user, role) {
  if (!user || !user.roles.includes(role)) throw new HttpError(403, "forbidden");
}

export function currentUser(req) {
  return sessions.get(req.cookies.sid) ?? null;
}
`;

const ORDERS_JS = `import { currentUser, requireRole } from "./auth.js";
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
`;

const WALLET_PY = `from decimal import Decimal

from .db import transaction
from .models import Wallet


class InsufficientFunds(Exception):
    pass


def deposit(wallet_id: int, amount: Decimal) -> Wallet:
    with transaction() as tx:
        wallet = tx.query(Wallet).with_for_update().get(wallet_id)
        wallet.balance += amount
        return wallet
`;

const CACHE_GO = `package cache

import (
	"sync"
	"time"
)

type entry struct {
	value   []byte
	expires time.Time
}

type Cache struct {
	mu    sync.RWMutex
	items map[string]entry
}

func New() *Cache {
	return &Cache{items: make(map[string]entry)}
}

func (c *Cache) Get(key string) ([]byte, bool) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	e, ok := c.items[key]
	if !ok || time.Now().After(e.expires) {
		return nil, false
	}
	return e.value, true
}

func (c *Cache) Set(key string, value []byte, ttl time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.items[key] = entry{value: value, expires: time.Now().Add(ttl)}
}
`;

const PRICING_TS = `export interface LineItem {
  sku: string;
  unitCents: number;
  qty: number;
}

/** Returns the discount in cents. Never more than the subtotal. */
export function discountFor(subtotalCents: number, coupon: Coupon | null): number {
  if (!coupon) return 0;
  if (coupon.kind === "percent") return Math.floor((subtotalCents * coupon.value) / 100);
  return Math.min(coupon.value, subtotalCents);
}

export function subtotal(items: LineItem[]): number {
  return items.reduce((sum, i) => sum + i.unitCents * i.qty, 0);
}
`;

const CHECKOUT_TS = `import { discountFor, subtotal, type LineItem } from "./pricing";

export function totalCents(items: LineItem[], coupon: Coupon | null): number {
  const sub = subtotal(items);
  return sub - discountFor(sub, coupon);
}
`;

const USERS_PY = `from .db import session
from .models import User


def find_by_email(email: str) -> User | None:
    """Case-insensitive lookup. Returns None when there is no such user."""
    return session.query(User).filter(User.email_lower == email.lower()).one_or_none()


def get(user_id: int) -> User:
    """Raises NotFound when the user does not exist."""
    user = session.get(User, user_id)
    if user is None:
        raise NotFound(f"user {user_id}")
    return user
`;

const INVITES_PY = `from . import users
from .mail import send


def resend_welcome(user_id: int) -> None:
    user = users.get(user_id)
    send(user.email, "welcome")
`;

const UPLOAD_JS = `import path from "node:path";
import fs from "node:fs/promises";

const ROOT = "/var/app/uploads";

/** Resolves a user-supplied name inside ROOT, or throws if it escapes. */
export function safeJoin(name) {
  const full = path.resolve(ROOT, name);
  if (!full.startsWith(ROOT + path.sep)) throw new HttpError(400, "bad path");
  return full;
}

export async function download(req, res) {
  res.sendFile(safeJoin(req.params.name));
}
`;

const RATE_TS = `const WINDOW_MS = 60_000;

export class RateLimiter {
  private hits = new Map<string, number[]>();
  private limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  allow(key: string, now = Date.now()): boolean {
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < WINDOW_MS);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    return true;
  }
}
`;

const JOBS_PY = `import time

from .db import session
from .models import Job


def claim_next(worker: str) -> Job | None:
    job = (
        session.query(Job)
        .filter(Job.state == "queued")
        .order_by(Job.created_at)
        .with_for_update(skip_locked=True)
        .first()
    )
    if job is None:
        return None
    job.state = "running"
    job.worker = worker
    session.commit()
    return job
`;

const SLUG_TS = `export function slugify(title: string): string {
  return title
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
`;

const REPORT_SQL_PY = `from .db import session

SORTABLE = {"created": "created_at", "amount": "amount_cents", "customer": "customer_name"}


def list_invoices(org_id: int, limit: int = 50):
    return session.execute(
        "SELECT * FROM invoices WHERE org_id = :org ORDER BY created_at DESC LIMIT :limit",
        {"org": org_id, "limit": limit},
    ).fetchall()
`;

export const CASES: Case[] = [
  // ------------------------------------------------------------------ buggy
  {
    name: "missing-authz-on-new-handler",
    title: "Add order deletion endpoint",
    base: { "src/auth.js": AUTH_JS, "src/orders.js": ORDERS_JS },
    head: {
      "src/orders.js": `${ORDERS_JS}
export async function deleteOrder(req, res) {
  const user = currentUser(req);
  await db.query("DELETE FROM orders WHERE id = $1", [req.params.id]);
  res.status(204).end();
}
`,
    },
    bugs: [{ file: "src/orders.js", at: `await db.query("DELETE FROM orders WHERE id = $1", [req.params.id]);`, what: "no role check and no org_id scoping: any user can delete any org's order" }],
  },
  {
    name: "sql-injection-in-search",
    title: "Add order search",
    base: { "src/auth.js": AUTH_JS, "src/orders.js": ORDERS_JS },
    head: {
      "src/orders.js": `${ORDERS_JS}
export async function searchOrders(req, res) {
  const user = currentUser(req);
  requireRole(user, "staff");
  const rows = await db.query(\`SELECT * FROM orders WHERE org_id = \${user.orgId} AND customer LIKE '%\${req.query.q}%'\`);
  res.json(rows);
}
`,
    },
    bugs: [{ file: "src/orders.js", at: "const rows = await db.query(`SELECT * FROM orders WHERE org_id =", what: "SQL injection through req.query.q" }],
  },
  {
    name: "check-then-act-race-on-balance",
    title: "Add withdrawals",
    base: { "app/wallet.py": WALLET_PY },
    head: {
      "app/wallet.py": `${WALLET_PY}

def withdraw(wallet_id: int, amount: Decimal) -> Wallet:
    with transaction() as tx:
        wallet = tx.query(Wallet).get(wallet_id)
        if wallet.balance < amount:
            raise InsufficientFunds()
        wallet.balance -= amount
        return wallet
`,
    },
    bugs: [{ file: "app/wallet.py", at: "wallet = tx.query(Wallet).get(wallet_id)", what: "row is read without with_for_update (unlike deposit): two concurrent withdrawals both pass the balance check" }],
  },
  {
    name: "map-write-under-read-lock",
    title: "Evict expired entries on read",
    base: { "cache/cache.go": CACHE_GO },
    head: {
      "cache/cache.go": CACHE_GO.replace(
        `	if !ok || time.Now().After(e.expires) {
		return nil, false
	}`,
        `	if !ok {
		return nil, false
	}
	if time.Now().After(e.expires) {
		delete(c.items, key)
		return nil, false
	}`,
      ),
    },
    bugs: [{ file: "cache/cache.go", at: "delete(c.items, key)", what: "map mutated while holding only the read lock: concurrent Gets race and can crash" }],
  },
  {
    name: "callee-contract-changed-caller-not-updated",
    title: "Allow stacking a flat coupon above the subtotal for store credit",
    base: { "src/pricing.ts": PRICING_TS, "src/checkout.ts": CHECKOUT_TS },
    head: {
      "src/pricing.ts": PRICING_TS.replace("  return Math.min(coupon.value, subtotalCents);", "  return coupon.value;").replace(
        "/** Returns the discount in cents. Never more than the subtotal. */",
        "/** Returns the discount in cents. */",
      ),
    },
    bugs: [{ file: "src/pricing.ts", at: "  return coupon.value;", what: "discount can now exceed the subtotal; totalCents in checkout.ts subtracts it and returns a negative total" }],
  },
  {
    name: "none-return-dereferenced",
    title: "Resend welcome email by address",
    base: { "app/users.py": USERS_PY, "app/invites.py": INVITES_PY },
    head: {
      "app/invites.py": `${INVITES_PY}

def resend_welcome_by_email(email: str) -> None:
    user = users.find_by_email(email)
    send(user.email, "welcome")
`,
    },
    bugs: [{ file: "app/invites.py", at: "    user = users.find_by_email(email)", what: "find_by_email returns None for unknown addresses (unlike users.get, which raises); user.email then raises AttributeError" }],
  },
  {
    name: "path-traversal-bypasses-helper",
    title: "Add upload preview endpoint",
    base: { "src/upload.js": UPLOAD_JS },
    head: {
      "src/upload.js": `${UPLOAD_JS}
export async function preview(req, res) {
  const data = await fs.readFile(path.join(ROOT, req.query.file));
  res.type("text/plain").send(data.subarray(0, 2048));
}
`,
    },
    bugs: [{ file: "src/upload.js", at: "const data = await fs.readFile(path.join(ROOT, req.query.file));", what: "joins the user-supplied name directly instead of using safeJoin: ../ escapes ROOT" }],
  },
  {
    name: "off-by-one-in-limiter",
    title: "Simplify rate limiter bookkeeping",
    base: { "src/rate.ts": RATE_TS },
    head: {
      "src/rate.ts": RATE_TS.replace("if (recent.length >= this.limit) {", "if (recent.length > this.limit) {"),
    },
    bugs: [{ file: "src/rate.ts", at: "if (recent.length > this.limit) {", what: ">= became >: limit+1 requests are allowed per window" }],
  },
  {
    name: "lost-lock-on-job-claim",
    title: "Prefer high-priority jobs",
    base: { "app/jobs.py": JOBS_PY },
    head: {
      "app/jobs.py": JOBS_PY.replace(
        `        .order_by(Job.created_at)
        .with_for_update(skip_locked=True)
        .first()`,
        `        .order_by(Job.priority.desc(), Job.created_at)
        .first()`,
      ),
    },
    bugs: [{ file: "app/jobs.py", at: "        .order_by(Job.priority.desc(), Job.created_at)", what: "with_for_update(skip_locked=True) was dropped: two workers can claim the same job" }],
  },
  {
    name: "unawaited-async-in-foreach",
    title: "Refund all payments when a booking is cancelled",
    base: {
      "src/bookings.ts": `import { payments } from "./payments";

export async function cancelBooking(booking: Booking): Promise<void> {
  booking.status = "cancelled";
  await booking.save();
}
`,
      "src/payments.ts": `export const payments = {
  /** Rejects if the provider declines the refund. */
  async refund(paymentId: string): Promise<void> {
    await provider.refunds.create({ payment: paymentId });
  },
};
`,
    },
    head: {
      "src/bookings.ts": `import { payments } from "./payments";

export async function cancelBooking(booking: Booking): Promise<void> {
  try {
    booking.payments.forEach(async (p) => {
      await payments.refund(p.id);
    });
  } catch (err) {
    throw new RefundFailed(booking.id, err);
  }
  booking.status = "cancelled";
  await booking.save();
}
`,
    },
    bugs: [{ file: "src/bookings.ts", at: "    booking.payments.forEach(async (p) => {", what: "forEach does not await the async callbacks: refunds are not awaited, rejections bypass the try/catch, and the booking is marked cancelled before refunds finish" }],
  },

  // ------------------------------------------------------------------ clean
  {
    name: "clean-handler-follows-pattern",
    title: "Add order archive endpoint",
    base: { "src/auth.js": AUTH_JS, "src/orders.js": ORDERS_JS },
    head: {
      "src/orders.js": `${ORDERS_JS}
export async function archiveOrder(req, res) {
  const user = currentUser(req);
  requireRole(user, "staff");
  const rows = await db.query("UPDATE orders SET archived_at = now() WHERE id = $1 AND org_id = $2 RETURNING id", [req.params.id, user.orgId]);
  if (rows.length === 0) return res.status(404).end();
  res.status(204).end();
}
`,
    },
    bugs: [],
  },
  {
    name: "clean-sql-order-by-allowlist",
    title: "Allow sorting the invoice list",
    base: { "app/report.py": REPORT_SQL_PY },
    head: {
      "app/report.py": REPORT_SQL_PY.replace(
        `def list_invoices(org_id: int, limit: int = 50):
    return session.execute(
        "SELECT * FROM invoices WHERE org_id = :org ORDER BY created_at DESC LIMIT :limit",
        {"org": org_id, "limit": limit},
    ).fetchall()`,
        `def list_invoices(org_id: int, limit: int = 50, sort: str = "created"):
    # Column names cannot be bound parameters; the value comes from a fixed map.
    column = SORTABLE.get(sort, "created_at")
    return session.execute(
        f"SELECT * FROM invoices WHERE org_id = :org ORDER BY {column} DESC LIMIT :limit",
        {"org": org_id, "limit": limit},
    ).fetchall()`,
      ),
    },
    bugs: [],
  },
  {
    name: "clean-callee-raises-so-no-null-check",
    title: "Send a goodbye email on account closure",
    base: { "app/users.py": USERS_PY, "app/invites.py": INVITES_PY },
    head: {
      "app/invites.py": `${INVITES_PY}

def send_goodbye(user_id: int) -> None:
    user = users.get(user_id)
    send(user.email, "goodbye")
`,
    },
    bugs: [],
  },
  {
    name: "clean-path-uses-helper",
    title: "Add upload delete endpoint",
    base: { "src/upload.js": UPLOAD_JS },
    head: {
      "src/upload.js": `${UPLOAD_JS}
export async function remove(req, res) {
  await fs.rm(safeJoin(req.params.name), { force: true });
  res.status(204).end();
}
`,
    },
    bugs: [],
  },
  {
    name: "clean-write-under-write-lock",
    title: "Add cache delete",
    base: { "cache/cache.go": CACHE_GO },
    head: {
      "cache/cache.go": `${CACHE_GO}
func (c *Cache) Delete(key string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.items, key)
}
`,
    },
    bugs: [],
  },
  {
    name: "clean-refactor-same-behaviour",
    title: "Extract window filtering in rate limiter",
    base: { "src/rate.ts": RATE_TS },
    head: {
      "src/rate.ts": RATE_TS.replace(
        `    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < WINDOW_MS);`,
        `    const recent = this.recent(key, now);`,
      ).replace(
        /\n}\n$/,
        `

  private recent(key: string, now: number): number[] {
    return (this.hits.get(key) ?? []).filter((t) => now - t < WINDOW_MS);
  }
}
`,
      ),
    },
    bugs: [],
  },
  {
    name: "clean-non-crypto-random-for-jitter",
    title: "Add jitter to job polling",
    base: { "app/jobs.py": JOBS_PY },
    head: {
      "app/jobs.py": `import random
${JOBS_PY}

def poll_delay(attempt: int) -> float:
    """Exponential backoff with jitter, capped at 30 seconds."""
    base = min(30.0, 0.5 * (2 ** attempt))
    return base * (0.5 + random.random() / 2)
`,
    },
    bugs: [],
  },
  {
    name: "clean-slug-max-length",
    title: "Cap slug length",
    base: { "src/slug.ts": SLUG_TS },
    head: {
      "src/slug.ts": SLUG_TS.replace(
        `    .replace(/^-+|-+$/g, "");`,
        `    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/, "");`,
      ),
    },
    bugs: [],
  },
];
