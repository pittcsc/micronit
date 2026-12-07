export function requireRole(user, role) {
  if (!user || !user.roles.includes(role)) throw new HttpError(403, "forbidden");
}
export function currentUser(req) {
  return sessions.get(req.cookies.sid) ?? null;
}
