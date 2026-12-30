import type { Express } from 'express'
import { z } from 'zod'
import { pool, tx, type Q } from './db.js'
import { HttpError, me, need, audit, employeeOf, visibleEmployeeIds, isManagerOf, pushNotification, HR_ROLES, type U } from './core.js'
import { dateStr } from './time.js'
import { local } from './attendance.js'

const uuid = z.string().uuid()
const text = (n: number) => z.string().trim().max(n)
const iso = (d: any) => String(d instanceof Date ? d.toISOString() : d).slice(0, 10)
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100
const dow = (d: string) => new Date(d + 'T00:00:00Z').getUTCDay() || 7                // 1 = Monday ... 7 = Sunday
const addDays = (d: string, n: number) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10) }
/** The leave year a date belongs to, named by the year it starts in (so a year starting in July 2026 is "2026" until June 2027). */
export const leaveYearOf = (d: string, startMonth: number) => { const y = Number(d.slice(0, 4)), m = Number(d.slice(5, 7)); return m >= startMonth ? y : y - 1 }
/** Leave booked for a year that has not started yet is taken from the leave earned so far, which then carries over. */
export const chargeYear = (date: string, startMonth: number, now: string) => Math.min(leaveYearOf(date, startMonth), leaveYearOf(now, startMonth))
/** Today's date in the company's own time zone (a Nairobi employer's day starts at 03:00 UTC the day before). */
export const tzToday = async (accountId: string, q: Q = pool) => local(new Date(), (await q.query('SELECT timezone FROM account_settings WHERE account_id=$1', [accountId])).rows[0].timezone).date
export const monthsBetween = (a: string, b: string) => (Number(b.slice(0, 4)) - Number(a.slice(0, 4))) * 12 + (Number(b.slice(5, 7)) - Number(a.slice(5, 7)))
async function cfg(q: Q, accountId: string) { return (await q.query('SELECT work_days,leave_year_start_month FROM account_settings WHERE account_id=$1', [accountId])).rows[0] as { work_days: number[]; leave_year_start_month: number } }
/** Days of leave between two dates. Working-day leave skips the company's rest days and public holidays; calendar leave (maternity, paternity) counts every day. */
export async function countLeaveDays(q: Q, accountId: string, basis: string, start: string, end: string) {
  if (basis === 'calendar') return Math.round((Date.parse(end) - Date.parse(start)) / 864e5) + 1
  const c = await cfg(q, accountId), hol = new Set((await q.query('SELECT on_date FROM holidays WHERE account_id=$1 AND on_date BETWEEN $2 AND $3', [accountId, start, end])).rows.map(r => iso(r.on_date)))
  let n = 0; for (let d = start; d <= end; d = addDays(d, 1)) if (c.work_days.includes(dow(d)) && !hol.has(d)) n++
  return n
}
const balanceOf = async (q: Q, employeeId: string, typeId: string, year: number) => Number((await q.query('SELECT coalesce(sum(days),0) AS b FROM leave_ledger WHERE employee_id=$1 AND leave_type_id=$2 AND year=$3', [employeeId, typeId, year])).rows[0].b)

/** Gives everyone their leave up to `asOf`: monthly types add a twelfth each month; annual types add the year's entitlement once (shortened for people who started part-way). Safe to run again. */
export async function accrueLeave(q: Q, accountId: string, asOf: string, employeeId?: string) {
  const c = await cfg(q, accountId), types = (await q.query("SELECT * FROM leave_types WHERE account_id=$1 AND active AND days_per_year>0", [accountId])).rows
  const emps = (await q.query("SELECT id,gender,hire_date FROM employees WHERE account_id=$1 AND status<>'exited' AND hire_date<=$2 AND ($3::uuid IS NULL OR id=$3)", [accountId, asOf, employeeId ?? null])).rows
  let added = 0
  for (const e of emps) for (const t of types) {
    if (t.gender && e.gender !== t.gender) continue
    const hire = iso(e.hire_date), year = leaveYearOf(asOf, c.leave_year_start_month), yStart = `${year}-${String(c.leave_year_start_month).padStart(2, '0')}-01`, from = hire > yStart ? hire : yStart
    if (t.accrual === 'monthly') {
      for (let ym = from.slice(0, 7); ym <= asOf.slice(0, 7);) {
        const r = await q.query('INSERT INTO leave_accruals(employee_id,leave_type_id,period) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1', [e.id, t.id, ym]); if (r.rowCount) { await q.query("INSERT INTO leave_ledger(account_id,employee_id,leave_type_id,year,kind,days,note) VALUES($1,$2,$3,$4,'accrual',$5,$6)", [accountId, e.id, t.id, year, r2(Number(t.days_per_year) / 12), `Monthly leave for ${ym}`]); added++ }
        const d = new Date(ym + '-01T00:00:00Z'); d.setUTCMonth(d.getUTCMonth() + 1); ym = d.toISOString().slice(0, 7)
      }
    } else {
      const r = await q.query('INSERT INTO leave_accruals(employee_id,leave_type_id,period) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1', [e.id, t.id, `year-${year}`])
      if (r.rowCount) { const monthsLeft = 12 - monthsBetween(yStart, from), days = hire > yStart ? r2(Number(t.days_per_year) * Math.max(0, Math.min(12, monthsLeft)) / 12) : Number(t.days_per_year); await q.query("INSERT INTO leave_ledger(account_id,employee_id,leave_type_id,year,kind,days,note) VALUES($1,$2,$3,$4,'entitlement',$5,$6)", [accountId, e.id, t.id, year, days, `Entitlement for leave year ${year}`]); added++ }
    }
  }
  return added
}
/** At the start of a new leave year, unused leave up to the type's carry-over limit moves forward and the rest expires. Safe to run again. */
export async function rolloverLeave(q: Q, accountId: string, newYear: number) {
  const types = (await q.query("SELECT * FROM leave_types WHERE account_id=$1 AND active AND days_per_year>0", [accountId])).rows, emps = (await q.query("SELECT id FROM employees WHERE account_id=$1 AND status<>'exited'", [accountId])).rows; let n = 0
  for (const e of emps) for (const t of types) {
    if (!(await q.query('INSERT INTO leave_accruals(employee_id,leave_type_id,period) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1', [e.id, t.id, `rollover-${newYear}`])).rowCount) continue
    const bal = await balanceOf(q, e.id, t.id, newYear - 1); if (bal <= 0) continue; const carry = Math.min(bal, Number(t.carry_over_max))
    if (carry > 0) await q.query("INSERT INTO leave_ledger(account_id,employee_id,leave_type_id,year,kind,days,note) VALUES($1,$2,$3,$4,'carry_in',$5,$6)", [accountId, e.id, t.id, newYear, carry, `Carried over from ${newYear - 1}`])
    if (bal - carry > 0) await q.query("INSERT INTO leave_ledger(account_id,employee_id,leave_type_id,year,kind,days,note) VALUES($1,$2,$3,$4,'expiry',$5,$6)", [accountId, e.id, t.id, newYear - 1, -(bal - carry), `Unused leave expired at the end of ${newYear - 1}`]); n++
  }
  return n
}

export function registerLeave(app: Express) {
  const any = need('admin', 'hr', 'payroll', 'finance', 'manager', 'employee', 'auditor'), hr = need('admin', 'hr'), act = need('admin', 'hr', 'manager', 'employee')
  // ---- leave types ----
  app.get('/api/leave/types', any, async (_q, res) => { res.json((await pool.query('SELECT * FROM leave_types WHERE account_id=$1 ORDER BY active DESC,name', [me(res).account_id])).rows.map(r => ({ ...r, days_per_year: Number(r.days_per_year), carry_over_max: Number(r.carry_over_max) }))) })
  const typeBody = z.object({ name: text(60).min(2), daysPerYear: z.number().min(0).max(366), accrual: z.enum(['annual', 'monthly']).default('annual'), carryOverMax: z.number().min(0).max(366).default(0), paid: z.boolean().default(true), dayBasis: z.enum(['working', 'calendar']).default('working'), requiresDocumentAfter: z.number().min(0).max(60).nullable().optional(), gender: z.enum(['female', 'male']).nullable().optional(), minNoticeDays: z.number().int().min(0).max(90).default(0), allowNegative: z.boolean().default(false), active: z.boolean().default(true) })
  app.post('/api/leave/types', hr, async (req, res) => {
    const u = me(res), b = typeBody.parse(req.body); const r = (await pool.query('INSERT INTO leave_types(account_id,name,days_per_year,accrual,carry_over_max,paid,day_basis,requires_document_after,gender,min_notice_days,allow_negative,active) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id', [u.account_id, b.name, b.daysPerYear, b.accrual, b.carryOverMax, b.paid, b.dayBasis, b.requiresDocumentAfter ?? null, b.gender ?? null, b.minNoticeDays, b.allowNegative, b.active])).rows[0]
    await audit(pool, u, 'leave_type.create', 'leave_type', r.id, { name: b.name }); res.status(201).json(r)
  })
  app.patch('/api/leave/types/:id', hr, async (req, res) => {
    const u = me(res), b = typeBody.partial().parse(req.body), r = await pool.query(`UPDATE leave_types SET name=COALESCE($1,name),days_per_year=COALESCE($2,days_per_year),accrual=COALESCE($3,accrual),carry_over_max=COALESCE($4,carry_over_max),paid=COALESCE($5,paid),day_basis=COALESCE($6,day_basis),min_notice_days=COALESCE($7,min_notice_days),allow_negative=COALESCE($8,allow_negative),active=COALESCE($9,active),
      requires_document_after=CASE WHEN $10 THEN $11 ELSE requires_document_after END WHERE id=$12 AND account_id=$13 RETURNING id`, [b.name ?? null, b.daysPerYear ?? null, b.accrual ?? null, b.carryOverMax ?? null, b.paid ?? null, b.dayBasis ?? null, b.minNoticeDays ?? null, b.allowNegative ?? null, b.active ?? null, 'requiresDocumentAfter' in b, b.requiresDocumentAfter ?? null, uuid.parse(req.params.id), u.account_id])
    if (!r.rowCount) throw new HttpError(404, 'Leave type not found'); await audit(pool, u, 'leave_type.update', 'leave_type', String(req.params.id), b); res.json({ ok: true })
  })
  app.post('/api/leave/accrue', hr, async (_q, res) => { const u = me(res), c = await cfg(pool, u.account_id), y = leaveYearOf((await tzToday(u.account_id)), c.leave_year_start_month); res.json({ accrued: await accrueLeave(pool, u.account_id, (await tzToday(u.account_id))), rolled_over: await rolloverLeave(pool, u.account_id, y) }) })

  // ---- balances ----
  app.get('/api/leave/balances', act, async (req, res) => {
    const u = me(res), q = z.object({ employeeId: uuid.optional() }).parse(req.query), id = q.employeeId ?? u.employee_id; if (!id) throw new HttpError(400, 'Choose an employee'); await employeeOf(u, id)
    const c = await cfg(pool, u.account_id), year = leaveYearOf((await tzToday(u.account_id)), c.leave_year_start_month); await accrueLeave(pool, u.account_id, (await tzToday(u.account_id)), id)
    const emp = (await pool.query('SELECT gender FROM employees WHERE id=$1', [id])).rows[0]
    const rows = (await pool.query(`SELECT t.id,t.name,t.paid,t.day_basis,t.allow_negative,t.days_per_year,t.gender,coalesce(sum(l.days) FILTER (WHERE l.kind IN ('entitlement','accrual','carry_in','adjustment')),0) AS earned,coalesce(-sum(l.days) FILTER (WHERE l.kind IN ('taken','reversal')),0) AS taken,coalesce(-sum(l.days) FILTER (WHERE l.kind='expiry'),0) AS expired,coalesce(sum(l.days),0) AS balance,
      coalesce((SELECT sum(r.days) FROM leave_requests r WHERE r.employee_id=$1 AND r.leave_type_id=t.id AND r.status='pending'),0) AS pending FROM leave_types t LEFT JOIN leave_ledger l ON l.leave_type_id=t.id AND l.employee_id=$1 AND l.year=$2 WHERE t.account_id=$3 AND t.active GROUP BY t.id ORDER BY t.name`, [id, year, u.account_id])).rows
    res.json({ year, balances: rows.filter(r => !r.gender || r.gender === emp.gender).map(r => ({ id: r.id, name: r.name, paid: r.paid, day_basis: r.day_basis, allow_negative: r.allow_negative, earned: Number(r.earned), taken: Number(r.taken), expired: Number(r.expired), balance: Number(r.balance), pending: Number(r.pending) })) })
  })
  app.post('/api/leave/adjust', hr, async (req, res) => {
    const u = me(res), b = z.object({ employeeId: uuid, leaveTypeId: uuid, days: z.number().min(-366).max(366).refine(v => v !== 0, 'Enter a number of days'), note: text(200).min(3) }).parse(req.body); await employeeOf(u, b.employeeId)
    if (!(await pool.query('SELECT 1 FROM leave_types WHERE id=$1 AND account_id=$2', [b.leaveTypeId, u.account_id])).rowCount) throw new HttpError(404, 'Leave type not found'); const c = await cfg(pool, u.account_id)
    await pool.query("INSERT INTO leave_ledger(account_id,employee_id,leave_type_id,year,kind,days,note,created_by) VALUES($1,$2,$3,$4,'adjustment',$5,$6,$7)", [u.account_id, b.employeeId, b.leaveTypeId, leaveYearOf((await tzToday(u.account_id)), c.leave_year_start_month), b.days, b.note, u.id]); await audit(pool, u, 'leave.adjust', 'employee', b.employeeId, b); res.json({ ok: true })
  })
  app.get('/api/leave/ledger', act, async (req, res) => {
    const u = me(res), q = z.object({ employeeId: uuid.optional(), leaveTypeId: uuid }).parse(req.query), id = q.employeeId ?? u.employee_id; if (!id) throw new HttpError(400, 'Choose an employee'); await employeeOf(u, id)
    res.json((await pool.query('SELECT l.id,l.year,l.kind,l.days,l.note,l.created_at FROM leave_ledger l WHERE l.employee_id=$1 AND l.leave_type_id=$2 ORDER BY l.id DESC LIMIT 200', [id, q.leaveTypeId])).rows.map(r => ({ ...r, days: Number(r.days) })))
  })

  // ---- requests ----
  /** The people who decide: the manager above the employee, otherwise HR and the administrator. Nobody decides their own request. */
  async function approversOf(accountId: string, employeeId: string) {
    const m = (await pool.query('SELECT manager_id FROM employees WHERE id=$1', [employeeId])).rows[0]?.manager_id
    const direct = m ? (await pool.query('SELECT id FROM users WHERE employee_id=$1 AND active', [m])).rows.map(r => r.id as string) : []
    const hrs = (await pool.query("SELECT id FROM users WHERE account_id=$1 AND active AND role IN ('hr','admin') AND (employee_id IS NULL OR employee_id<>$2)", [accountId, employeeId])).rows.map(r => r.id as string)
    return { direct, all: [...new Set([...direct, ...hrs])] }
  }
  app.post('/api/leave/requests', act, async (req, res) => {
    const u = me(res), b = z.object({ employeeId: uuid.optional(), leaveTypeId: uuid, startDate: dateStr, endDate: dateStr, reason: text(300).optional() }).parse(req.body), empId = b.employeeId ?? u.employee_id
    if (!empId) throw new HttpError(400, 'Your login is not linked to an employee record'); if (empId !== u.employee_id && !HR_ROLES.includes(u.role)) throw new HttpError(403, 'You can only ask for leave for yourself')
    const e = await employeeOf(u, empId); if (e.status === 'exited') throw new HttpError(400, 'This employee has left')
    const t = (await pool.query('SELECT * FROM leave_types WHERE id=$1 AND account_id=$2 AND active', [b.leaveTypeId, u.account_id])).rows[0]; if (!t) throw new HttpError(404, 'Leave type not found')
    if (b.endDate < b.startDate) throw new HttpError(400, 'The last day is before the first day'); if (t.gender && e.gender !== t.gender) throw new HttpError(400, `${t.name} is not available for this employee`)
    if (!HR_ROLES.includes(u.role) && b.startDate < addDays((await tzToday(u.account_id)), t.min_notice_days)) throw new HttpError(400, `${t.name} needs ${t.min_notice_days} day(s) notice. Ask HR if this is urgent.`)
    if (b.startDate < iso(e.hire_date)) throw new HttpError(400, 'Leave cannot start before the employee joined')
    const days = await countLeaveDays(pool, u.account_id, t.day_basis, b.startDate, b.endDate); if (days <= 0) throw new HttpError(400, 'Those dates have no working days (weekends and public holidays are not counted)')
    const c = await cfg(pool, u.account_id), year = chargeYear(b.startDate, c.leave_year_start_month, await tzToday(u.account_id)); await accrueLeave(pool, u.account_id, b.startDate > (await tzToday(u.account_id)) ? (await tzToday(u.account_id)) : b.startDate, empId)
    const clash = (await pool.query("SELECT start_date,end_date FROM leave_requests WHERE employee_id=$1 AND status IN ('pending','approved') AND start_date<=$3 AND end_date>=$2 LIMIT 1", [empId, b.startDate, b.endDate])).rows[0]; if (clash) throw new HttpError(409, `This overlaps leave already asked for (${iso(clash.start_date)} to ${iso(clash.end_date)})`)
    if (!t.allow_negative) { const pend = Number((await pool.query("SELECT coalesce(sum(days),0) AS d FROM leave_requests WHERE employee_id=$1 AND leave_type_id=$2 AND status='pending'", [empId, t.id])).rows[0].d), bal = await balanceOf(pool, empId, t.id, year); if (bal - pend < days) throw new HttpError(400, `Not enough ${t.name}: ${bal - pend} day(s) available, ${days} asked for`) }
    const r = (await pool.query('INSERT INTO leave_requests(account_id,employee_id,leave_type_id,start_date,end_date,days,reason) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id', [u.account_id, empId, t.id, b.startDate, b.endDate, days, b.reason ?? null])).rows[0]
    const ap = await approversOf(u.account_id, empId); await pushNotification(pool, ap.all, `Leave to approve: ${e.first_name} ${e.last_name}`, `${t.name}, ${b.startDate} to ${b.endDate} (${days} day${days === 1 ? '' : 's'})`, '#/leave'); await audit(pool, u, 'leave.request', 'employee', empId, { id: r.id, days })
    res.status(201).json({ id: r.id, days, needs_document: t.requires_document_after !== null && days > Number(t.requires_document_after) })
  })
  app.get('/api/leave/requests', act, async (req, res) => {
    const u = me(res), q = z.object({ status: z.enum(['pending', 'approved', 'rejected', 'cancelled']).optional(), employeeId: uuid.optional(), mine: z.enum(['1']).optional() }).parse(req.query), vis = await visibleEmployeeIds(u)
    res.json((await pool.query(`SELECT r.id,r.employee_id,e.employee_no,e.first_name||' '||e.last_name AS employee,t.name AS type,t.requires_document_after,r.start_date,r.end_date,r.days,r.reason,r.status,r.decision_note,r.created_at,d.name AS decided_by,
      EXISTS (SELECT 1 FROM documents x WHERE x.entity_type='leave' AND x.entity_id=r.id) AS has_document FROM leave_requests r JOIN employees e ON e.id=r.employee_id JOIN leave_types t ON t.id=r.leave_type_id LEFT JOIN users d ON d.id=r.decided_by
      WHERE r.account_id=$1 AND ($2::text IS NULL OR r.status=$2) AND ($3::uuid IS NULL OR r.employee_id=$3) AND ($4::uuid[] IS NULL OR r.employee_id=ANY($4)) AND ($5::boolean IS NOT TRUE OR r.employee_id=$6) ORDER BY (r.status='pending') DESC,r.start_date DESC LIMIT 300`, [u.account_id, q.status ?? null, q.employeeId ?? null, vis, q.mine === '1', u.employee_id])).rows.map(r => ({ ...r, days: Number(r.days) })))
  })
  async function mayDecide(u: U, r: { employee_id: string }) {
    if (u.employee_id === r.employee_id) return false
    if (HR_ROLES.includes(u.role)) return true
    return u.role === 'manager' && !!u.employee_id && (await isManagerOf(u.employee_id, r.employee_id))
  }
  app.post('/api/leave/requests/:id/decide', need('admin', 'hr', 'manager'), async (req, res) => {
    const u = me(res), b = z.object({ approve: z.boolean(), note: text(300).optional() }).parse(req.body)
    await tx(async c => {
      const r = (await c.query("SELECT r.*,t.name AS type,t.requires_document_after,t.allow_negative,t.day_basis FROM leave_requests r JOIN leave_types t ON t.id=r.leave_type_id WHERE r.id=$1 AND r.account_id=$2 AND r.status='pending' FOR UPDATE OF r", [uuid.parse(req.params.id), u.account_id])).rows[0]; if (!r) throw new HttpError(404, 'No such pending request')
      if (u.employee_id === r.employee_id) throw new HttpError(403, 'Someone else must decide your own leave'); if (!(await mayDecide(u, r))) throw new HttpError(403, 'You are not this person\'s manager')
      if (!b.approve && !b.note) throw new HttpError(400, 'Give a reason so the employee knows why')
      if (b.approve) {
        if (r.requires_document_after !== null && Number(r.days) > Number(r.requires_document_after) && !(await c.query("SELECT 1 FROM documents WHERE entity_type='leave' AND entity_id=$1", [r.id])).rowCount) throw new HttpError(400, `${r.type} of more than ${r.requires_document_after} day(s) needs a document (for example a medical note). Ask the employee to attach it.`)
        const cf = await cfg(c, u.account_id), year = chargeYear(iso(r.start_date), cf.leave_year_start_month, await tzToday(u.account_id)); const bal = await balanceOf(c, r.employee_id, r.leave_type_id, year)
        if (!r.allow_negative && bal < Number(r.days)) throw new HttpError(400, `Only ${bal} day(s) of ${r.type} left`)
        if ((await c.query("SELECT 1 FROM leave_requests WHERE employee_id=$1 AND status='approved' AND start_date<=$3 AND end_date>=$2 AND id<>$4", [r.employee_id, iso(r.start_date), iso(r.end_date), r.id])).rowCount) throw new HttpError(409, 'This overlaps approved leave')
        await c.query("INSERT INTO leave_ledger(account_id,employee_id,leave_type_id,year,kind,days,request_id,note,created_by) VALUES($1,$2,$3,$4,'taken',$5,$6,$7,$8)", [u.account_id, r.employee_id, r.leave_type_id, year, -Number(r.days), r.id, `${r.type} ${iso(r.start_date)} to ${iso(r.end_date)}`, u.id])
      }
      await c.query('UPDATE leave_requests SET status=$2,decided_by=$3,decided_at=now(),decision_note=$4 WHERE id=$1', [r.id, b.approve ? 'approved' : 'rejected', u.id, b.note ?? null]); await audit(c, u, b.approve ? 'leave.approve' : 'leave.reject', 'employee', r.employee_id, { id: r.id })
      const us = (await c.query('SELECT id FROM users WHERE employee_id=$1 AND active', [r.employee_id])).rows.map(x => x.id as string); await pushNotification(c, us, `Your ${r.type} was ${b.approve ? 'approved' : 'declined'}`, `${iso(r.start_date)} to ${iso(r.end_date)}${b.note ? '. ' + b.note : ''}`, '#/leave')
    }); res.json({ ok: true })
  })
  app.post('/api/leave/requests/:id/cancel', act, async (req, res) => {
    const u = me(res)
    await tx(async c => {
      const r = (await c.query("SELECT * FROM leave_requests WHERE id=$1 AND account_id=$2 AND status IN ('pending','approved') FOR UPDATE", [uuid.parse(req.params.id), u.account_id])).rows[0]; if (!r) throw new HttpError(404, 'No such request')
      const own = u.employee_id === r.employee_id; if (!own && !HR_ROLES.includes(u.role)) throw new HttpError(403, 'You cannot cancel this')
      if (r.status === 'approved' && own && !HR_ROLES.includes(u.role) && iso(r.start_date) <= (await tzToday(u.account_id))) throw new HttpError(400, 'This leave has already started. Ask HR to change it.')
      if (r.status === 'approved') { const cf = await cfg(c, u.account_id); await c.query("INSERT INTO leave_ledger(account_id,employee_id,leave_type_id,year,kind,days,request_id,note,created_by) VALUES($1,$2,$3,$4,'reversal',$5,$6,'Leave cancelled',$7)", [u.account_id, r.employee_id, r.leave_type_id, chargeYear(iso(r.start_date), cf.leave_year_start_month, await tzToday(u.account_id)), Number(r.days), r.id, u.id]) }
      await c.query("UPDATE leave_requests SET status='cancelled',decided_by=COALESCE(decided_by,$2),decided_at=COALESCE(decided_at,now()) WHERE id=$1", [r.id, u.id]); await audit(c, u, 'leave.cancel', 'employee', r.employee_id, { id: r.id })
    }); res.json({ ok: true })
  })
  // Who is away. HR sees everyone and the type of leave; a manager sees their team; an employee sees colleagues in their department as "away" without the reason.
  app.get('/api/leave/calendar', act, async (req, res) => {
    const u = me(res), q = z.object({ from: dateStr, to: dateStr }).parse(req.query); if (q.to < q.from || Date.parse(q.to) - Date.parse(q.from) > 100 * 864e5) throw new HttpError(400, 'Choose a range of up to 100 days')
    const me_ = u.employee_id ? (await pool.query('SELECT department_id FROM employees WHERE id=$1', [u.employee_id])).rows[0] : null, vis = await visibleEmployeeIds(u), hrAll = HR_ROLES.includes(u.role)
    const rows = (await pool.query(`SELECT r.id,r.employee_id,e.first_name||' '||e.last_name AS employee,t.name AS type,r.start_date,r.end_date,r.status FROM leave_requests r JOIN employees e ON e.id=r.employee_id JOIN leave_types t ON t.id=r.leave_type_id WHERE r.account_id=$1 AND r.status IN ('approved','pending') AND r.start_date<=$3 AND r.end_date>=$2 AND ($4::uuid[] IS NULL OR r.employee_id=ANY($4) OR e.department_id IS NOT DISTINCT FROM $5) AND e.status<>'exited' ORDER BY r.start_date`, [u.account_id, q.from, q.to, hrAll ? null : vis, me_?.department_id ?? null])).rows
    const mine = new Set(vis ?? []); res.json(rows.map(r => ({ id: r.id, employee_id: r.employee_id, employee: r.employee, start_date: iso(r.start_date), end_date: iso(r.end_date), status: hrAll || mine.has(r.employee_id) ? r.status : 'approved', type: hrAll || mine.has(r.employee_id) ? r.type : 'away' })).filter(r => hrAll || r.status === 'approved' || mine.has(r.employee_id)).map(({ employee_id: _e, ...rest }) => rest))
  })
}
