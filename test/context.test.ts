import assert from "node:assert/strict";
import { test } from "node:test";
import { ContextRetriever, blockEnd, defName, renderSnippets } from "../src/context.ts";
import { parseDiff } from "../src/diff.ts";
import { Repo } from "../src/git.ts";
import { makeRepo } from "./helpers.ts";

test("defName recognises definitions across languages and ignores control flow", () => {
  const yes: [string, string][] = [
    ["export async function loadUser(id) {", "loadUser"],
    ["export const handler = async (req, res) => {", "handler"],
    ["  async findById(id: string): Promise<User> {", "findById"],
    ["class OrderService extends Base {", "OrderService"],
    ["export interface Session {", "Session"],
    ["def charge_card(amount, currency):", "charge_card"],
    ["    async def refresh(self):", "refresh"],
    ["func (s *Server) HandleLogin(w http.ResponseWriter, r *http.Request) {", "HandleLogin"],
    ["pub async fn verify_token(t: &str) -> Result<Claims> {", "verify_token"],
    ["  def self.find_active(scope)", "find_active"],
    ["    public List<Order> listOrders(String userId) {", "listOrders"],
    ["CREATE TABLE IF NOT EXISTS user_roles (", "user_roles"],
  ];
  for (const [line, name] of yes) assert.equal(defName(line), name, line);
  for (const line of ["  if (ready) {", "  for (const x of xs) {", "  return foo(bar);", "} else if (x) {", "  while (queue.length) {", "const total = a + b;", "  callSomething(arg);"])
    assert.equal(defName(line), undefined, line);
});

test("blockEnd follows braces and indentation", () => {
  const js = ["function a() {", "  if (x) {", "    y();", "  }", "}", "function b() {}"];
  assert.equal(blockEnd(js, 1), 5);
  assert.equal(blockEnd(js, 6), 6);
  const py = ["def a():", "    x = 1", "", "    return x", "", "def b():", "    pass"];
  assert.equal(blockEnd(py, 1), 4);
  const rb = ["def a", "  x", "end", "def b", "end"];
  assert.equal(blockEnd(rb, 1), 3);
});

const BASE = {
  "src/auth.ts": `export function requireRole(user: User, role: string): void {
  if (!user.roles.includes(role)) throw new Error("forbidden");
}

export function currentUser(req: Request): User {
  return sessions.get(req.cookies.sid);
}
`,
  "src/orders.ts": `import { currentUser, requireRole } from "./auth";

export function listOrders(req: Request) {
  const user = currentUser(req);
  requireRole(user, "staff");
  return db.orders.all();
}

export function totalFor(order: Order): number {
  let total = 0;
  for (const item of order.items) {
    total += item.price * item.qty;
  }
  const tax = total * 0.07;
  const shipping = total > 50 ? 0 : 5;
  const discount = order.coupon ? 3 : 0;
  return total + tax + shipping - discount;
}
`,
  "src/invoice.ts": `import { totalFor } from "./orders";

export function renderInvoice(order: Order): string {
  const amount = totalFor(order);
  return \`Total: \${amount.toFixed(2)}\`;
}
`,
};

test("retrieves the enclosing function, used definitions, callers and an outline", async () => {
  const head = {
    "src/orders.ts": BASE["src/orders.ts"]
      .replace("return total + tax + shipping - discount;", "return Math.round(total + tax + shipping - discount);")
      .concat(`\nexport function deleteOrder(req: Request, id: string) {\n  const user = currentUser(req);\n  return db.orders.delete(id);\n}\n`),
  };
  const { dir, shas } = makeRepo([BASE, head]);
  const repo = new Repo(dir);
  const files = parseDiff(await repo.diff(shas[0]!, shas[1]!));
  const snips = await new ContextRetriever(repo, shas[1]!).forFile(files[0]!, files, 4_000);
  const kinds = snips.map((s) => `${s.kind}:${s.symbol}@${s.path}`);

  // totalFor is 10 lines; the hunk shows only its tail, so the whole body is supplied.
  assert.ok(kinds.includes("enclosing:totalFor@src/orders.ts"), kinds.join(" "));
  // The new handler calls currentUser, defined in another file.
  assert.ok(kinds.includes("definition:currentUser@src/auth.ts"), kinds.join(" "));
  // totalFor's behaviour changed; its caller in invoice.ts is shown.
  assert.ok(kinds.includes("caller:totalFor@src/invoice.ts"), kinds.join(" "));
  assert.ok(kinds.some((k) => k.startsWith("outline:")));
  const text = renderSnippets(snips);
  assert.match(text, /requireRole|currentUser/);
  assert.match(text, /amount = totalFor\(order\)/);
});

test("respects the token allowance and tolerates missing files", async () => {
  const { dir, shas } = makeRepo([BASE, { "src/orders.ts": BASE["src/orders.ts"].replace("0.07", "0.08") }]);
  const repo = new Repo(dir);
  const files = parseDiff(await repo.diff(shas[0]!, shas[1]!));
  const r = new ContextRetriever(repo, shas[1]!);
  assert.deepEqual(await r.forFile(files[0]!, files, 0), []);
  const small = await r.forFile(files[0]!, files, 60);
  assert.ok(small.reduce((n, s) => n + s.text.length, 0) < 60 * 4);
  assert.equal(await r.window("nope.ts", 1, 5, 5), undefined);
});
