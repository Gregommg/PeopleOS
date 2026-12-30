import type { Express } from 'express'
import { z } from 'zod'
import { pool } from './db.js'
import { HttpError, me, need, audit } from './core.js'
import { dateStr } from './time.js'

const uuid = z.string().uuid()
const text = (n: number) => z.string().trim().max(n)
const opt = (n: number) => text(n).optional().transform(v => (v ? v : null))
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time like 08:00')

/** Organisation structure: locations, departments, job titles, shifts and public holidays. */
export function registerOrg(app: Express) {
  const read = need('admin', 'hr', 'payroll', 'finance', 'manager', 'employee', 'auditor'), hr = need('admin', 'hr')
  app.get('/api/locations', read, async (_q, res) => { res.json((await pool.query('SELECT l.id,l.name,l.address,(SELECT count(*)::int FROM employees e WHERE e.location_id=l.id AND e.status<>\'exited\') AS employees FROM locations l WHERE l.account_id=$1 ORDER BY l.name', [me(res).account_id])).rows) })
  app.post('/api/locations', hr, async (req, res) => { const u = me(res), b = z.object({ name: text(80).min(1), address: opt(200) }).parse(req.body); res.status(201).json((await pool.query('INSERT INTO locations(account_id,name,address) VALUES($1,$2,$3) RETURNING id', [u.account_id, b.name, b.address])).rows[0]) })
  app.patch('/api/locations/:id', hr, async (req, res) => { const u = me(res), b = z.object({ name: text(80).min(1).optional(), address: opt(200) }).parse(req.body); const r = await pool.query('UPDATE locations SET name=COALESCE($1,name),address=COALESCE($2,address) WHERE id=$3 AND account_id=$4 RETURNING id', [b.name ?? null, b.address ?? null, uuid.parse(req.params.id), u.account_id]); if (!r.rowCount) throw new HttpError(404, 'Not found'); res.json({ ok: true }) })

  app.get('/api/departments', read, async (_q, res) => {
    res.json((await pool.query(`SELECT d.id,d.name,d.active,d.head_employee_id,h.first_name||' '||h.last_name AS head,(SELECT count(*)::int FROM employees e WHERE e.department_id=d.id AND e.status<>'exited') AS employees FROM departments d LEFT JOIN employees h ON h.id=d.head_employee_id WHERE d.account_id=$1 ORDER BY d.name`, [me(res).account_id])).rows)
  })
  async function headCheck(accountId: string, id: string | null) { if (id && !(await pool.query("SELECT 1 FROM employees WHERE id=$1 AND account_id=$2 AND status<>'exited'", [id, accountId])).rowCount) throw new HttpError(400, 'Choose the head of department from your current employees') }
  app.post('/api/departments', hr, async (req, res) => { const u = me(res), b = z.object({ name: text(80).min(1), headEmployeeId: uuid.nullable().optional() }).parse(req.body); await headCheck(u.account_id, b.headEmployeeId ?? null); res.status(201).json((await pool.query('INSERT INTO departments(account_id,name,head_employee_id) VALUES($1,$2,$3) RETURNING id', [u.account_id, b.name, b.headEmployeeId ?? null])).rows[0]) })
  app.patch('/api/departments/:id', hr, async (req, res) => {
    const u = me(res), b = z.object({ name: text(80).min(1).optional(), headEmployeeId: uuid.nullable().optional(), active: z.boolean().optional() }).parse(req.body); if (b.headEmployeeId) await headCheck(u.account_id, b.headEmployeeId)
    const r = await pool.query('UPDATE departments SET name=COALESCE($1,name),head_employee_id=CASE WHEN $2 THEN $3 ELSE head_employee_id END,active=COALESCE($4,active) WHERE id=$5 AND account_id=$6 RETURNING id', [b.name ?? null, 'headEmployeeId' in b, b.headEmployeeId ?? null, b.active ?? null, uuid.parse(req.params.id), u.account_id]); if (!r.rowCount) throw new HttpError(404, 'Not found'); res.json({ ok: true })
  })
  app.get('/api/positions', read, async (_q, res) => { res.json((await pool.query("SELECT p.id,p.title,p.grade,p.active,(SELECT count(*)::int FROM employees e WHERE e.position_id=p.id AND e.status<>'exited') AS employees FROM positions p WHERE p.account_id=$1 ORDER BY p.title", [me(res).account_id])).rows) })
  app.post('/api/positions', hr, async (req, res) => { const u = me(res), b = z.object({ title: text(80).min(1), grade: opt(20) }).parse(req.body); res.status(201).json((await pool.query('INSERT INTO positions(account_id,title,grade) VALUES($1,$2,$3) RETURNING id', [u.account_id, b.title, b.grade])).rows[0]) })
  app.patch('/api/positions/:id', hr, async (req, res) => { const u = me(res), b = z.object({ title: text(80).min(1).optional(), grade: opt(20), active: z.boolean().optional() }).parse(req.body); const r = await pool.query('UPDATE positions SET title=COALESCE($1,title),grade=COALESCE($2,grade),active=COALESCE($3,active) WHERE id=$4 AND account_id=$5 RETURNING id', [b.title ?? null, b.grade ?? null, b.active ?? null, uuid.parse(req.params.id), u.account_id]); if (!r.rowCount) throw new HttpError(404, 'Not found'); res.json({ ok: true }) })

  app.get('/api/shifts', read, async (_q, res) => { res.json((await pool.query("SELECT id,name,to_char(start_time,'HH24:MI') AS start_time,to_char(end_time,'HH24:MI') AS end_time,grace_minutes,break_minutes,(SELECT count(*)::int FROM employees e WHERE e.shift_id=shifts.id AND e.status<>'exited') AS employees FROM shifts WHERE account_id=$1 ORDER BY start_time,name", [me(res).account_id])).rows) })
  app.post('/api/shifts', hr, async (req, res) => {
    const u = me(res), b = z.object({ name: text(60).min(1), startTime: time, endTime: time, graceMinutes: z.number().int().min(0).max(120).default(10), breakMinutes: z.number().int().min(0).max(240).default(60) }).parse(req.body)
    if (b.endTime <= b.startTime) throw new HttpError(400, 'A shift must end after it starts (night shifts that cross midnight are not supported)')
    res.status(201).json((await pool.query('INSERT INTO shifts(account_id,name,start_time,end_time,grace_minutes,break_minutes) VALUES($1,$2,$3,$4,$5,$6) RETURNING id', [u.account_id, b.name, b.startTime, b.endTime, b.graceMinutes, b.breakMinutes])).rows[0])
  })
  app.get('/api/holidays', read, async (req, res) => {
    const q = z.object({ year: z.coerce.number().int().min(2000).max(2100).optional() }).parse(req.query), y = q.year ?? new Date().getUTCFullYear()
    res.json((await pool.query('SELECT id,on_date,name FROM holidays WHERE account_id=$1 AND on_date BETWEEN $2 AND $3 ORDER BY on_date', [me(res).account_id, `${y}-01-01`, `${y}-12-31`])).rows)
  })
  app.post('/api/holidays', hr, async (req, res) => { const u = me(res), b = z.object({ onDate: dateStr, name: text(80).min(1) }).parse(req.body); const r = (await pool.query('INSERT INTO holidays(account_id,on_date,name) VALUES($1,$2,$3) RETURNING id', [u.account_id, b.onDate, b.name])).rows[0]; await audit(pool, u, 'holiday.add', 'holiday', r.id, b); res.status(201).json(r) })
  app.delete('/api/holidays/:id', hr, async (req, res) => { await pool.query('DELETE FROM holidays WHERE id=$1 AND account_id=$2', [uuid.parse(req.params.id), me(res).account_id]); res.json({ ok: true }) })
}
