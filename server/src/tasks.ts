import type { Express } from 'express'
import { z } from 'zod'
import { pool } from './db.js'
import { HttpError, me, need, audit, employeeOf, visibleEmployeeIds, isManagerOf, HR_ROLES, type U } from './core.js'

const uuid = z.string().uuid()
const text = (n: number) => z.string().trim().max(n)
const OWNERS = ['hr', 'manager', 'it', 'finance', 'employee'] as const

/** Onboarding and offboarding checklists: a company template copied into tasks for each person, each task belonging to a role. */
export function registerTasks(app: Express) {
  const any = need('admin', 'hr', 'payroll', 'finance', 'manager', 'employee', 'auditor'), act = need('admin', 'hr', 'finance', 'manager', 'employee'), hr = need('admin', 'hr')
  app.get('/api/checklists', need('admin', 'hr'), async (_q, res) => { res.json((await pool.query('SELECT kind,items FROM checklist_templates WHERE account_id=$1 ORDER BY kind', [me(res).account_id])).rows) })
  app.put('/api/checklists/:kind', hr, async (req, res) => {
    const u = me(res), kind = z.enum(['onboarding', 'offboarding']).parse(req.params.kind), b = z.object({ items: z.array(z.object({ title: text(120).min(2), owner: z.enum(OWNERS), due_days: z.number().int().min(-60).max(90) })).max(40) }).parse(req.body)
    await pool.query('INSERT INTO checklist_templates(account_id,kind,items) VALUES($1,$2,$3) ON CONFLICT (account_id,kind) DO UPDATE SET items=$3', [u.account_id, kind, JSON.stringify(b.items)]); await audit(pool, u, 'checklist.update', 'checklist', kind, { items: b.items.length }); res.json({ ok: true })
  })
  app.get('/api/employees/:id/tasks', any, async (req, res) => {
    const u = me(res), id = uuid.parse(req.params.id), q = z.object({ kind: z.enum(['onboarding', 'offboarding']).optional() }).parse(req.query); await employeeOf(u, id)
    const self = u.employee_id === id, all = HR_ROLES.includes(u.role) || u.role === 'auditor'
    res.json((await pool.query(`SELECT t.id,t.kind,t.title,t.owner_role,t.due_date,t.done_at,t.note,d.name AS done_by FROM employee_tasks t LEFT JOIN users d ON d.id=t.done_by WHERE t.employee_id=$1 AND ($2::text IS NULL OR t.kind=$2) AND ($3::boolean OR ($4::boolean AND t.owner_role='employee') OR (NOT $4::boolean AND t.owner_role IN ('manager'))) ORDER BY t.kind,t.sort`, [id, q.kind ?? null, all || u.role === 'finance', self])).rows)
  })
  async function mayWork(u: U, t: { employee_id: string; owner_role: string }) {
    if (HR_ROLES.includes(u.role)) return true
    if (t.owner_role === 'finance') return u.role === 'finance'
    if (t.owner_role === 'employee') return u.employee_id === t.employee_id
    if (t.owner_role === 'manager') return u.role === 'manager' && !!u.employee_id && (await isManagerOf(u.employee_id, t.employee_id))
    return false                                                                         // IT tasks are ticked off by HR once IT confirms
  }
  app.patch('/api/tasks/:id', act, async (req, res) => {
    const u = me(res), b = z.object({ done: z.boolean(), note: text(200).optional() }).parse(req.body), t = (await pool.query('SELECT * FROM employee_tasks WHERE id=$1 AND account_id=$2', [uuid.parse(req.params.id), u.account_id])).rows[0]; if (!t) throw new HttpError(404, 'Task not found')
    if (!(await mayWork(u, t))) throw new HttpError(403, 'This task belongs to someone else'); await pool.query('UPDATE employee_tasks SET done_at=CASE WHEN $2 THEN now() ELSE NULL END,done_by=CASE WHEN $2 THEN $3::uuid ELSE NULL END,note=COALESCE($4,note) WHERE id=$1', [t.id, b.done, u.id, b.note ?? null]); await audit(pool, u, b.done ? 'task.done' : 'task.reopen', 'employee', t.employee_id, { title: t.title }); res.json({ ok: true })
  })
  // What is waiting for me: HR sees every open HR and IT task; a manager sees their reports'; an employee sees their own; finance sees pay tasks.
  app.get('/api/tasks/mine', any, async (_q, res) => {
    const u = me(res), vis = await visibleEmployeeIds(u), where = HR_ROLES.includes(u.role) ? "t.owner_role IN ('hr','it')" : u.role === 'finance' ? "t.owner_role='finance'" : u.role === 'manager' ? `t.owner_role='manager' AND t.employee_id<>$3` : `t.owner_role='employee' AND t.employee_id=$3`
    if (u.role === 'auditor' || u.role === 'payroll') return void res.json([])
    res.json((await pool.query(`SELECT t.id,t.kind,t.title,t.owner_role,t.due_date,e.first_name||' '||e.last_name AS employee,e.id AS employee_id FROM employee_tasks t JOIN employees e ON e.id=t.employee_id WHERE t.account_id=$1 AND t.done_at IS NULL AND ($2::uuid[] IS NULL OR t.employee_id=ANY($2)) AND ($3::uuid IS NULL OR $3::uuid IS NOT NULL) AND ${where} AND e.status<>'exited' ORDER BY t.due_date NULLS LAST LIMIT 100`, [u.account_id, vis, u.employee_id])).rows)
  })
  // Before someone leaves: what is still open.
  app.get('/api/employees/:id/exit-check', hr, async (req, res) => {
    const u = me(res), id = uuid.parse(req.params.id); await employeeOf(u, id)
    const open = (await pool.query("SELECT title,owner_role FROM employee_tasks WHERE employee_id=$1 AND kind='offboarding' AND done_at IS NULL ORDER BY sort", [id])).rows, assets = (await pool.query('SELECT description,tag FROM employee_assets WHERE employee_id=$1 AND returned_on IS NULL', [id])).rows
    const leave = (await pool.query(`SELECT t.name,coalesce(sum(l.days),0) AS days FROM leave_types t JOIN leave_ledger l ON l.leave_type_id=t.id AND l.employee_id=$1 WHERE t.account_id=$2 AND t.paid AND t.days_per_year>0 AND t.gender IS NULL AND t.name ILIKE '%annual%' GROUP BY t.name`, [id, u.account_id])).rows
    res.json({ open_tasks: open, unreturned_assets: assets, leave_balances: leave.map(r => ({ name: r.name, days: Number(r.days) })) })
  })
}
