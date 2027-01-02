import type { Express } from 'express'
import { z } from 'zod'
import { pool, tx, type Q } from './db.js'
import { HttpError, me, need, audit, employeeOf, visibleEmployeeIds, isManagerOf, pushNotification, HR_ROLES, type U } from './core.js'
import { dateStr } from './time.js'

const uuid = z.string().uuid()
const text = (n: number) => z.string().trim().max(n)
const iso = (d: any) => String(d instanceof Date ? d.toISOString() : d).slice(0, 10)
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time like 08:30')
const dow = (d: string) => new Date(d + 'T00:00:00Z').getUTCDay() || 7
const addDays = (d: string, n: number) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10) }
const mins = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5))
const tzOffset = (ms: number, tz: string) => { const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }); const p = Object.fromEntries(f.formatToParts(new Date(ms)).map(x => [x.type, x.value])); return (Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - ms) / 60000 }
/** The date and minutes-since-midnight of a moment in the company's own time zone. */
export const local = (at: Date | string, tz: string) => { const ms = new Date(at).getTime(), o = tzOffset(ms, tz), d = new Date(ms + o * 60000).toISOString(); return { date: d.slice(0, 10), minutes: Number(d.slice(11, 13)) * 60 + Number(d.slice(14, 16)) } }
export const localToUtc = (date: string, time: string, tz: string) => { const [y, m, d] = date.split('-').map(Number), guess = Date.UTC(y, m - 1, d, Number(time.slice(0, 2)), Number(time.slice(3, 5))); return new Date(guess - tzOffset(guess, tz) * 60000) }
export type Day = { date: string; first_in: string | null; last_out: string | null; worked_minutes: number; late_minutes: number; status: 'present' | 'late' | 'absent' | 'leave' | 'holiday' | 'rest' | 'incomplete' | 'upcoming' | 'not_employed'; leave_type?: string }
const fmt = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`

/** Works out each day from the clock events, the shift, public holidays and approved leave. A day with only a clock-in and no clock-out is "incomplete" (it needs a correction). */
export async function daySummaries(q: Q, accountId: string, employeeId: string, from: string, to: string): Promise<Day[]> {
  const cfg = (await q.query('SELECT work_days,timezone FROM account_settings WHERE account_id=$1', [accountId])).rows[0], tz = cfg.timezone as string
  const e = (await q.query('SELECT hire_date,exit_date,shift_id FROM employees WHERE id=$1', [employeeId])).rows[0]
  const sh = (await q.query("SELECT to_char(start_time,'HH24:MI') AS s,grace_minutes,break_minutes FROM shifts WHERE id=$1", [e.shift_id])).rows[0] ?? { s: '08:00', grace_minutes: 10, break_minutes: 60 }
  const wide = (await q.query('SELECT kind,at FROM attendance_events WHERE employee_id=$1 AND at BETWEEN $2 AND $3 ORDER BY at', [employeeId, new Date(Date.parse(from) - 864e5), new Date(Date.parse(to) + 2 * 864e5)])).rows
  const byDay = new Map<string, { kind: string; minutes: number }[]>(); for (const ev of wide) { const l = local(ev.at, tz); byDay.set(l.date, [...(byDay.get(l.date) ?? []), { kind: ev.kind, minutes: l.minutes }]) }
  const hol = new Set((await q.query('SELECT on_date FROM holidays WHERE account_id=$1 AND on_date BETWEEN $2 AND $3', [accountId, from, to])).rows.map(r => iso(r.on_date)))
  const leave = (await q.query("SELECT r.start_date,r.end_date,t.name FROM leave_requests r JOIN leave_types t ON t.id=r.leave_type_id WHERE r.employee_id=$1 AND r.status='approved' AND r.start_date<=$3 AND r.end_date>=$2", [employeeId, from, to])).rows
  const today = local(new Date(), tz).date, hire = iso(e.hire_date), exit = e.exit_date ? iso(e.exit_date) : null, out: Day[] = []
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const evs = byDay.get(d) ?? [], ins = evs.filter(x => x.kind === 'in'), outs = evs.filter(x => x.kind === 'out'), lv = leave.find(l => iso(l.start_date) <= d && iso(l.end_date) >= d)
    const base: Day = { date: d, first_in: null, last_out: null, worked_minutes: 0, late_minutes: 0, status: 'absent' }
    if (d < hire || (exit && d > exit)) { out.push({ ...base, status: 'not_employed' }); continue }
    if (ins.length) { base.first_in = fmt(ins[0].minutes); const lastOut = outs.length ? outs[outs.length - 1] : null; if (lastOut && lastOut.minutes > ins[0].minutes) { base.last_out = fmt(lastOut.minutes); const span = lastOut.minutes - ins[0].minutes; base.worked_minutes = Math.max(0, span - (span > 300 ? sh.break_minutes : 0)) }
      base.late_minutes = Math.max(0, ins[0].minutes - (mins(sh.s) + sh.grace_minutes)); base.status = !base.last_out ? 'incomplete' : base.late_minutes > 0 ? 'late' : 'present'; out.push(base); continue }
    if (lv) out.push({ ...base, status: 'leave', leave_type: lv.name }); else if (hol.has(d)) out.push({ ...base, status: 'holiday' }); else if (!cfg.work_days.includes(dow(d))) out.push({ ...base, status: 'rest' }); else out.push({ ...base, status: d >= today ? 'upcoming' : 'absent' })
  }
  return out
}

export function registerAttendance(app: Express) {
  const act = need('admin', 'hr', 'manager', 'employee'), boss = need('admin', 'hr', 'manager'), hr = need('admin', 'hr'), any = need('admin', 'hr', 'payroll', 'finance', 'manager', 'employee', 'auditor')
  const tzOf = async (accountId: string) => (await pool.query('SELECT timezone FROM account_settings WHERE account_id=$1', [accountId])).rows[0].timezone as string
  const today = async (accountId: string) => local(new Date(), await tzOf(accountId)).date
  // ---- clocking in and out. Only the time is recorded: no location, no device details, no photos. ----
  app.post('/api/attendance/clock', act, async (_q, res) => {
    const u = me(res); if (!u.employee_id) throw new HttpError(400, 'Your login is not linked to an employee record')
    const cfg = (await pool.query('SELECT self_clock,timezone FROM account_settings WHERE account_id=$1', [u.account_id])).rows[0]; if (!cfg.self_clock) throw new HttpError(403, 'Clocking in on the web is switched off. Ask HR.')
    const e = await employeeOf(u, u.employee_id); if (['exited', 'suspended'].includes(e.status)) throw new HttpError(403, 'You cannot clock in right now. Please speak to HR.')
    const now = new Date(), day = local(now, cfg.timezone).date, evs = (await pool.query('SELECT kind,at FROM attendance_events WHERE employee_id=$1 AND at>=$2 ORDER BY at', [u.employee_id, new Date(now.getTime() - 36 * 3600e3)])).rows.filter(x => local(x.at, cfg.timezone).date === day)
    const lastEv = evs.at(-1); if (lastEv && now.getTime() - new Date(lastEv.at).getTime() < 60e3) throw new HttpError(429, 'You just clocked. Wait a minute.')
    const kind = !lastEv || lastEv.kind === 'out' ? 'in' : 'out'; await pool.query("INSERT INTO attendance_events(account_id,employee_id,kind,at,method,created_by) VALUES($1,$2,$3,$4,'web',$5)", [u.account_id, u.employee_id, kind, now, u.id]); res.json({ kind, at: now.toISOString() })
  })
  app.get('/api/attendance/today', act, async (_q, res) => {
    const u = me(res); if (!u.employee_id) return void res.json({ linked: false }); const tz = await tzOf(u.account_id), day = local(new Date(), tz).date
    const evs = (await pool.query('SELECT kind,at FROM attendance_events WHERE employee_id=$1 AND at>=$2 ORDER BY at', [u.employee_id, new Date(Date.now() - 36 * 3600e3)])).rows.filter(x => local(x.at, tz).date === day)
    res.json({ linked: true, date: day, clocked_in: evs.at(-1)?.kind === 'in', events: evs.map(x => ({ kind: x.kind, at: x.at })) })
  })
  app.get('/api/attendance/days', any, async (req, res) => {
    const u = me(res), q = z.object({ employeeId: uuid.optional(), from: dateStr, to: dateStr }).parse(req.query), id = q.employeeId ?? u.employee_id; if (!id) throw new HttpError(400, 'Choose an employee'); await employeeOf(u, id)
    if (['payroll', 'finance'].includes(u.role) && u.employee_id !== id) throw new HttpError(403, 'You do not have permission to see attendance'); if (q.to < q.from || Date.parse(q.to) - Date.parse(q.from) > 95 * 864e5) throw new HttpError(400, 'Choose a range of up to 95 days')
    res.json(await daySummaries(pool, u.account_id, id, q.from, q.to))
  })
  // Problems to look at: late arrivals, forgotten clock-outs, unexplained absences.
  app.get('/api/attendance/exceptions', boss, async (req, res) => {
    const u = me(res), q = z.object({ from: dateStr, to: dateStr }).parse(req.query); if (q.to < q.from || Date.parse(q.to) - Date.parse(q.from) > 35 * 864e5) throw new HttpError(400, 'Choose a range of up to 35 days')
    const vis = await visibleEmployeeIds(u), emps = (await pool.query("SELECT id,employee_no,first_name||' '||last_name AS name FROM employees WHERE account_id=$1 AND status NOT IN ('exited','suspended') AND ($2::uuid[] IS NULL OR id=ANY($2)) AND ($3::uuid IS NULL OR id<>$3) ORDER BY first_name", [u.account_id, vis, u.role === 'manager' ? u.employee_id : null])).rows, out: any[] = []
    for (const e of emps) for (const d of await daySummaries(pool, u.account_id, e.id, q.from, q.to)) if (['late', 'incomplete', 'absent'].includes(d.status)) out.push({ employee_id: e.id, employee_no: e.employee_no, employee: e.name, ...d })
    res.json(out)
  })
  app.get('/api/attendance/summary', boss, async (req, res) => {
    const u = me(res), q = z.object({ from: dateStr, to: dateStr }).parse(req.query); if (q.to < q.from || Date.parse(q.to) - Date.parse(q.from) > 95 * 864e5) throw new HttpError(400, 'Choose a range of up to 95 days')
    const vis = await visibleEmployeeIds(u), emps = (await pool.query("SELECT id,employee_no,first_name||' '||last_name AS name FROM employees WHERE account_id=$1 AND status<>'exited' AND ($2::uuid[] IS NULL OR id=ANY($2)) ORDER BY first_name", [u.account_id, vis])).rows
    const ot = (await pool.query("SELECT employee_id,sum(hours) AS h FROM overtime_requests WHERE account_id=$1 AND status='approved' AND on_date BETWEEN $2 AND $3 GROUP BY employee_id", [u.account_id, q.from, q.to])).rows
    const out = []; for (const e of emps) { const days = await daySummaries(pool, u.account_id, e.id, q.from, q.to), c = (s: string) => days.filter(d => d.status === s).length; out.push({ employee_id: e.id, employee_no: e.employee_no, employee: e.name, present: c('present'), late: c('late'), absent: c('absent'), incomplete: c('incomplete'), leave: c('leave'), worked_hours: Math.round(days.reduce((a, d) => a + d.worked_minutes, 0) / 6) / 10, overtime_hours: Number(ot.find(o => o.employee_id === e.id)?.h ?? 0) }) }
    res.json(out)
  })
  app.post('/api/attendance/manual', hr, async (req, res) => {
    const u = me(res), b = z.object({ employeeId: uuid, events: z.array(z.object({ kind: z.enum(['in', 'out']), date: dateStr, time: hhmm })).min(1).max(20), note: text(200).min(3) }).parse(req.body); await employeeOf(u, b.employeeId); const tz = await tzOf(u.account_id); let added = 0
    for (const ev of b.events) { const at = localToUtc(ev.date, ev.time, tz); if (at.getTime() > Date.now() + 3600e3) throw new HttpError(400, 'A clock time cannot be in the future'); added += (await pool.query("INSERT INTO attendance_events(account_id,employee_id,kind,at,method,note,created_by) VALUES($1,$2,$3,$4,'manual',$5,$6) ON CONFLICT DO NOTHING", [u.account_id, b.employeeId, ev.kind, at, b.note, u.id])).rowCount ?? 0 }
    await audit(pool, u, 'attendance.manual', 'employee', b.employeeId, { added, note: b.note }); res.status(201).json({ added })
  })
  // A clock-machine or spreadsheet export: employee number, date and time, in or out.
  app.post('/api/attendance/import', hr, async (req, res) => {
    const u = me(res), b = z.object({ rows: z.array(z.object({ employeeNo: text(30), date: dateStr, time: hhmm, kind: z.enum(['in', 'out']) })).min(1).max(5000) }).parse(req.body), tz = await tzOf(u.account_id)
    const emps = new Map((await pool.query('SELECT id,employee_no FROM employees WHERE account_id=$1', [u.account_id])).rows.map(r => [String(r.employee_no).toUpperCase(), r.id as string])); let added = 0, dup = 0; const problems: string[] = []
    await tx(async c => { for (const [i, r] of b.rows.entries()) { const id = emps.get(r.employeeNo.toUpperCase()); if (!id) { problems.push(`Row ${i + 1}: no employee ${r.employeeNo}`); continue } const x = await c.query("INSERT INTO attendance_events(account_id,employee_id,kind,at,method,created_by) VALUES($1,$2,$3,$4,'import',$5) ON CONFLICT DO NOTHING", [u.account_id, id, r.kind, localToUtc(r.date, r.time, tz), u.id]); x.rowCount ? added++ : dup++ } await audit(c, u, 'attendance.import', 'account', u.account_id, { added, dup }) })
    res.status(201).json({ added, duplicates: dup, problems: problems.slice(0, 20) })
  })
  // ---- corrections ----
  app.post('/api/attendance/corrections', act, async (req, res) => {
    const u = me(res), b = z.object({ employeeId: uuid.optional(), onDate: dateStr, inTime: hhmm.nullable().optional(), outTime: hhmm.nullable().optional(), reason: text(300).min(3) }).parse(req.body), id = b.employeeId ?? u.employee_id
    if (!id) throw new HttpError(400, 'Your login is not linked to an employee record'); if (id !== u.employee_id && !HR_ROLES.includes(u.role)) throw new HttpError(403, 'You can only correct your own attendance'); await employeeOf(u, id)
    if (!b.inTime && !b.outTime) throw new HttpError(400, 'Give the time you arrived, or the time you left, or both'); if (b.inTime && b.outTime && b.outTime <= b.inTime) throw new HttpError(400, 'The leaving time must be after the arrival time'); if (b.onDate > await today(u.account_id)) throw new HttpError(400, 'You cannot correct a future day')
    if ((await pool.query("SELECT 1 FROM attendance_corrections WHERE employee_id=$1 AND on_date=$2 AND status='pending'", [id, b.onDate])).rowCount) throw new HttpError(409, 'A correction for that day is already waiting')
    const r = (await pool.query('INSERT INTO attendance_corrections(account_id,employee_id,on_date,in_time,out_time,reason) VALUES($1,$2,$3,$4,$5,$6) RETURNING id', [u.account_id, id, b.onDate, b.inTime ?? null, b.outTime ?? null, b.reason])).rows[0]
    const m = (await pool.query('SELECT manager_id FROM employees WHERE id=$1', [id])).rows[0]?.manager_id, who = m ? (await pool.query('SELECT id FROM users WHERE employee_id=$1 AND active', [m])).rows.map(x => x.id as string) : (await pool.query("SELECT id FROM users WHERE account_id=$1 AND active AND role IN ('hr','admin') AND (employee_id IS NULL OR employee_id<>$2)", [u.account_id, id])).rows.map(x => x.id as string)
    await pushNotification(pool, who, 'Attendance correction to approve', `${b.onDate}: ${b.reason}`, '#/attendance'); res.status(201).json(r)
  })
  app.get('/api/attendance/corrections', act, async (req, res) => {
    const u = me(res), q = z.object({ status: z.enum(['pending', 'approved', 'rejected']).optional() }).parse(req.query), vis = await visibleEmployeeIds(u)
    res.json((await pool.query(`SELECT c.id,c.employee_id,e.first_name||' '||e.last_name AS employee,c.on_date,to_char(c.in_time,'HH24:MI') AS in_time,to_char(c.out_time,'HH24:MI') AS out_time,c.reason,c.status,c.created_at FROM attendance_corrections c JOIN employees e ON e.id=c.employee_id WHERE c.account_id=$1 AND ($2::text IS NULL OR c.status=$2) AND ($3::uuid[] IS NULL OR c.employee_id=ANY($3)) ORDER BY (c.status='pending') DESC,c.on_date DESC LIMIT 200`, [u.account_id, q.status ?? null, vis])).rows)
  })
  async function mayDecide(u: U, employeeId: string) { if (u.employee_id === employeeId) return false; if (HR_ROLES.includes(u.role)) return true; return u.role === 'manager' && !!u.employee_id && (await isManagerOf(u.employee_id, employeeId)) }
  app.post('/api/attendance/corrections/:id/decide', boss, async (req, res) => {
    const u = me(res), b = z.object({ approve: z.boolean() }).parse(req.body), tz = await tzOf(u.account_id)
    await tx(async c => {
      const k = (await c.query("SELECT *,to_char(in_time,'HH24:MI') AS i,to_char(out_time,'HH24:MI') AS o FROM attendance_corrections WHERE id=$1 AND account_id=$2 AND status='pending' FOR UPDATE", [uuid.parse(req.params.id), u.account_id])).rows[0]; if (!k) throw new HttpError(404, 'No such pending correction')
      if (!(await mayDecide(u, k.employee_id))) throw new HttpError(403, k.employee_id === u.employee_id ? 'Someone else must approve your own correction' : 'You are not this person\'s manager')
      if (b.approve) { if (k.i) await c.query("INSERT INTO attendance_events(account_id,employee_id,kind,at,method,note,created_by) VALUES($1,$2,'in',$3,'manual','Correction approved',$4) ON CONFLICT DO NOTHING", [u.account_id, k.employee_id, localToUtc(iso(k.on_date), k.i, tz), u.id]); if (k.o) await c.query("INSERT INTO attendance_events(account_id,employee_id,kind,at,method,note,created_by) VALUES($1,$2,'out',$3,'manual','Correction approved',$4) ON CONFLICT DO NOTHING", [u.account_id, k.employee_id, localToUtc(iso(k.on_date), k.o, tz), u.id]) }
      await c.query('UPDATE attendance_corrections SET status=$2,decided_by=$3,decided_at=now() WHERE id=$1', [k.id, b.approve ? 'approved' : 'rejected', u.id]); await audit(c, u, b.approve ? 'attendance.correction_approve' : 'attendance.correction_reject', 'employee', k.employee_id, { date: iso(k.on_date) })
      const us = (await c.query('SELECT id FROM users WHERE employee_id=$1 AND active', [k.employee_id])).rows.map(x => x.id as string); await pushNotification(c, us, `Your attendance correction was ${b.approve ? 'approved' : 'declined'}`, iso(k.on_date), '#/attendance')
    }); res.json({ ok: true })
  })
  // ---- overtime ----
  app.post('/api/overtime', act, async (req, res) => {
    const u = me(res), b = z.object({ employeeId: uuid.optional(), onDate: dateStr, hours: z.number().min(0.25).max(16), reason: text(300).optional() }).parse(req.body), id = b.employeeId ?? u.employee_id
    if (!id) throw new HttpError(400, 'Your login is not linked to an employee record'); if (id !== u.employee_id && !HR_ROLES.includes(u.role)) throw new HttpError(403, 'You can only ask for your own overtime'); await employeeOf(u, id)
    if (b.onDate > await today(u.account_id)) throw new HttpError(400, 'Overtime can only be claimed for a day that has happened'); if ((await pool.query("SELECT 1 FROM overtime_requests WHERE employee_id=$1 AND on_date=$2 AND status<>'rejected'", [id, b.onDate])).rowCount) throw new HttpError(409, 'Overtime for that day was already asked for')
    const cfg = (await pool.query('SELECT work_days FROM account_settings WHERE account_id=$1', [u.account_id])).rows[0], hol = (await pool.query('SELECT 1 FROM holidays WHERE account_id=$1 AND on_date=$2', [u.account_id, b.onDate])).rowCount, kind = hol ? 'holiday' : cfg.work_days.includes(dow(b.onDate)) ? 'weekday' : 'restday'
    const r = (await pool.query('INSERT INTO overtime_requests(account_id,employee_id,on_date,hours,day_kind,reason) VALUES($1,$2,$3,$4,$5,$6) RETURNING id', [u.account_id, id, b.onDate, b.hours, kind, b.reason ?? null])).rows[0]
    const m = (await pool.query('SELECT manager_id FROM employees WHERE id=$1', [id])).rows[0]?.manager_id, who = m ? (await pool.query('SELECT id FROM users WHERE employee_id=$1 AND active', [m])).rows.map(x => x.id as string) : (await pool.query("SELECT id FROM users WHERE account_id=$1 AND active AND role IN ('hr','admin') AND (employee_id IS NULL OR employee_id<>$2)", [u.account_id, id])).rows.map(x => x.id as string)
    await pushNotification(pool, who, 'Overtime to approve', `${b.hours} hour(s) on ${b.onDate}`, '#/attendance'); res.status(201).json({ id: r.id, day_kind: kind })
  })
  app.get('/api/overtime', act, async (req, res) => {
    const u = me(res), q = z.object({ status: z.enum(['pending', 'approved', 'rejected']).optional() }).parse(req.query), vis = await visibleEmployeeIds(u)
    res.json((await pool.query(`SELECT o.id,o.employee_id,e.first_name||' '||e.last_name AS employee,o.on_date,o.hours,o.day_kind,o.reason,o.status,o.payroll_period_id IS NOT NULL AS paid FROM overtime_requests o JOIN employees e ON e.id=o.employee_id WHERE o.account_id=$1 AND ($2::text IS NULL OR o.status=$2) AND ($3::uuid[] IS NULL OR o.employee_id=ANY($3)) ORDER BY (o.status='pending') DESC,o.on_date DESC LIMIT 200`, [u.account_id, q.status ?? null, vis])).rows.map(r => ({ ...r, hours: Number(r.hours) })))
  })
  app.post('/api/overtime/:id/decide', boss, async (req, res) => {
    const u = me(res), b = z.object({ approve: z.boolean() }).parse(req.body)
    const o = (await pool.query("SELECT * FROM overtime_requests WHERE id=$1 AND account_id=$2 AND status='pending'", [uuid.parse(req.params.id), u.account_id])).rows[0]; if (!o) throw new HttpError(404, 'No such pending request'); if (!(await mayDecide(u, o.employee_id))) throw new HttpError(403, o.employee_id === u.employee_id ? 'Someone else must approve your own overtime' : 'You are not this person\'s manager')
    await pool.query('UPDATE overtime_requests SET status=$2,decided_by=$3,decided_at=now() WHERE id=$1', [o.id, b.approve ? 'approved' : 'rejected', u.id]); await audit(pool, u, b.approve ? 'overtime.approve' : 'overtime.reject', 'employee', o.employee_id, { hours: Number(o.hours), date: iso(o.on_date) })
    const us = (await pool.query('SELECT id FROM users WHERE employee_id=$1 AND active', [o.employee_id])).rows.map(x => x.id as string); await pushNotification(pool, us, `Your overtime was ${b.approve ? 'approved' : 'declined'}`, `${Number(o.hours)} hour(s) on ${iso(o.on_date)}`, '#/attendance'); res.json({ ok: true })
  })
}
