import { deliverPush } from './push.js'
import type { NextFunction, Request, Response } from 'express'
import crypto from 'node:crypto'
import jwt from 'jsonwebtoken'
import { pool, type Q } from './db.js'
import type { Mailer } from './mail.js'

export type Role = 'admin' | 'hr' | 'payroll' | 'finance' | 'manager' | 'employee' | 'auditor'
export const OFFICE: Role[] = ['admin', 'hr', 'payroll', 'finance', 'auditor']
export type U = { id: string; account_id: string; role: Role; name: string; email: string; is_platform: boolean; must_change_password: boolean; employee_id: string | null; password_changed_at?: Date }
export class HttpError extends Error { constructor(public status: number, message: string, public details?: string[]) { super(message) } }
export const me = (res: Response) => res.locals.user as U
export const money = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100
export const GRACE_DAYS = 7
export const appUrl = () => (process.env.APP_URL ?? '').replace(/\/$/, '')
export const hashTok = (t: string) => crypto.createHash('sha256').update(t).digest('hex')
export const secret = () => {
  const s = process.env.JWT_SECRET
  if (!s || s.length < 32) throw new Error('JWT_SECRET must be set to 32+ characters')
  return s
}
export const sign = (id: string, pv: Date) => jwt.sign({ uid: id, pv: pv.getTime() }, secret(), { expiresIn: '15m' })
export const audit = (q: Q, u: { id: string; account_id: string }, action: string, entity: string, id: string, detail: object = {}) =>
  q.query('INSERT INTO audit_logs(account_id,actor_id,action,entity,entity_id,detail) VALUES($1,$2,$3,$4,$5,$6)', [u.account_id, u.id, action, entity, id, JSON.stringify(detail)])
export const need = (...roles: Role[]) => (_q: Request, res: Response, next: NextFunction) =>
  roles.includes(me(res).role) ? next() : next(new HttpError(403, 'You do not have permission for this action'))

export function subState(o: { period_end: Date | string; paid: boolean }, now = new Date()) {
  const end = new Date(o.period_end).getTime(), t = now.getTime()
  if (t <= end) return o.paid ? 'active' : 'trialing'
  return t <= end + GRACE_DAYS * 864e5 ? 'grace' : 'suspended'
}
export async function authenticate(req: Request, res: Response, next: NextFunction) {
  const token = req.headers.authorization?.replace(/^Bearer /, '')
  if (!token) throw new HttpError(401, 'Sign in required')
  let p: { uid: string; pv: number }
  try { p = jwt.verify(token, secret()) as { uid: string; pv: number } } catch { throw new HttpError(401, 'Session expired, sign in again') }
  const { rows } = await pool.query(`SELECT u.id,u.account_id,u.role,u.name,u.email,u.is_platform,u.must_change_password,u.password_changed_at,u.employee_id,
    a.period_end,a.paid,a.plan_code,a.name AS account_name,a.is_demo FROM users u JOIN accounts a ON a.id=u.account_id WHERE u.id=$1 AND u.active`, [p.uid])
  const r = rows[0]
  if (!r || p.pv !== new Date(r.password_changed_at).getTime()) throw new HttpError(401, 'Session expired, sign in again')
  const state = subState(r)
  res.locals.user = { id: r.id, account_id: r.account_id, role: r.role, name: r.name, email: r.email, is_platform: r.is_platform, must_change_password: r.must_change_password, employee_id: r.employee_id }
  res.locals.sub = { state, plan: r.plan_code, periodEnd: r.period_end, account: r.account_name, demo: r.is_demo }
  if (r.must_change_password && !['/me', '/auth/change-password'].includes(req.path)) throw new HttpError(403, 'Please choose a new password first')
  if (state === 'suspended' && !r.is_platform && req.method !== 'GET' && !req.path.startsWith('/billing') && !req.path.startsWith('/auth/'))
    throw new HttpError(402, 'This account\'s subscription has expired. The administrator can renew it under Billing.')
  next()
}

export function makeNotifier(mail: Mailer) {
  const send = (to: string[], subject: string, text: string) => {
    const list = [...new Set(to)].filter(Boolean)
    if (list.length) mail(list, subject, text).catch(e => console.error('email failed:', (e as Error).message))
  }
  const sendNow = async (to: string[], subject: string, text: string): Promise<{ ok: boolean; error?: string }> => {
    const list = [...new Set(to)].filter(Boolean)
    try { await mail(list, subject, text); return { ok: true } } catch (e) { console.error('email failed:', (e as Error).message); return { ok: false, error: (e as Error).message } }
  }
  return { send, sendNow }
}
export type Notifier = ReturnType<typeof makeNotifier>
/** Sends now and tells the truth: if the email fails, the caller gets the link so it can be passed on by hand. */
export async function emailOrLink(notify: Notifier, to: string, subject: string, text: string, link: string) {
  const r = await notify.sendNow([to], subject, text)
  return r.ok ? { emailSent: true } : { emailSent: false, emailError: r.error, link }
}
/** In-app notification (the bell) for one or more users. */
export async function pushNotification(q: Q, userIds: string[], title: string, body: string | null, link: string | null) {
  for (const id of new Set(userIds)) await q.query('INSERT INTO notifications(user_id,title,body,link) VALUES($1,$2,$3,$4)', [id, title, body, link])
  void deliverPush(userIds, title, body, link)     // also to their phones, if they turned that on
}
export const staffUsers = async (accountId: string, roles: Role[] = ['admin', 'hr'], q: Q = pool) =>
  (await q.query('SELECT id,email,name FROM users WHERE account_id=$1 AND active AND role=ANY($2::text[]) AND NOT is_platform', [accountId, roles])).rows as { id: string; email: string; name: string }[]

export async function makeToken(c: Q, purpose: 'invite' | 'reset', email: string, accountId: string, role: string | null, userId: string | null, hours: number, detail: object = {}) {
  const raw = crypto.randomBytes(32).toString('base64url')
  await c.query(`INSERT INTO auth_tokens(purpose,email,account_id,role,user_id,detail,token_hash,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,now()+make_interval(hours=>$8::int))`,
    [purpose, email, accountId, role, userId, JSON.stringify(detail), hashTok(raw), hours])
  return raw
}
const COOKIE = 'po_session', SESSION_DAYS = 180
export const cookieOf = (req: Request) => (req.headers.cookie ?? '').split(';').map(c => c.trim()).find(c => c.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1)
const cookieOpts = (req: Request) => ({ httpOnly: true, sameSite: 'strict' as const, secure: req.secure, path: '/api/auth', maxAge: SESSION_DAYS * 864e5 })
export const SESSION = { COOKIE, SESSION_DAYS, cookieOpts }
/** Long-lived login: random token in an httpOnly cookie; only its hash is stored. */
export async function startSession(req: Request, res: Response, userId: string) {
  const raw = crypto.randomBytes(32).toString('base64url')
  await pool.query('INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+make_interval(days=>$3::int))', [userId, hashTok(raw), SESSION_DAYS])
  res.cookie(COOKIE, raw, cookieOpts(req))
}


export async function assertEmployeeSlot(accountId: string, q: Q = pool) {
  const r = (await q.query(`SELECT p.max_employees, (SELECT count(*)::int FROM employees WHERE account_id=$1 AND status IN ('active','probation','on_notice','suspended')) AS used FROM accounts a JOIN plans p ON p.code=a.plan_code WHERE a.id=$1`, [accountId])).rows[0]
  if (r.used >= r.max_employees) throw new HttpError(402, `Your plan allows ${r.max_employees} employees. Upgrade your plan to add more.`)
}

// ---------------- who may see which people ----------------
/** HR, payroll, finance, auditor and the administrator see every employee record (what they see in it depends on their role). A manager sees themselves and everyone who reports to them, directly or through others. An employee sees only themselves. Returns null for "everyone". */
export async function visibleEmployeeIds(u: U, q: Q = pool): Promise<string[] | null> {
  if (OFFICE.includes(u.role)) return null
  if (!u.employee_id) return []
  if (u.role === 'employee') return [u.employee_id]
  const r = await q.query(`WITH RECURSIVE t AS (SELECT id FROM employees WHERE id=$1 UNION SELECT e.id FROM employees e JOIN t ON e.manager_id=t.id) SELECT id FROM t`, [u.employee_id])
  return r.rows.map(x => x.id as string)
}
/** The employee record, only if this person may see it. Otherwise "not found", so nobody learns who exists. */
export async function employeeOf(u: U, id: string, q: Q = pool) {
  const e = (await q.query('SELECT * FROM employees WHERE id=$1 AND account_id=$2', [id, u.account_id])).rows[0]
  const vis = e ? await visibleEmployeeIds(u, q) : []
  if (!e || (vis !== null && !vis.includes(id))) throw new HttpError(404, 'Employee not found')
  return e
}
/** Is `managerId` above `employeeId` in the reporting line? */
export async function isManagerOf(managerId: string, employeeId: string, q: Q = pool) {
  return !!(await q.query(`WITH RECURSIVE t AS (SELECT id,manager_id FROM employees WHERE id=$2 UNION SELECT e.id,e.manager_id FROM employees e JOIN t ON e.id=t.manager_id) SELECT 1 FROM t WHERE manager_id=$1 LIMIT 1`, [managerId, employeeId])).rowCount
}
/** Pay, identity numbers and health or disciplinary details are shown only to these roles. */
export const PAY_ROLES: Role[] = ['admin', 'hr', 'payroll', 'finance']
export const HR_ROLES: Role[] = ['admin', 'hr']
export const normRef = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '')
