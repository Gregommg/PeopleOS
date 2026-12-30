import type { Express } from 'express'
import { z } from 'zod'
import { pool, tx } from './db.js'
import { HttpError, me, need, audit, employeeOf, visibleEmployeeIds, isManagerOf, pushNotification, PAY_ROLES, HR_ROLES, type U } from './core.js'
import { dateStr } from './time.js'

const uuid = z.string().uuid()
const text = (n: number) => z.string().trim().max(n)

/** Performance reviews, objectives, feedback, skills, training and development plans. */
export function registerPerformance(app: Express) {
  const act = need('admin', 'hr', 'manager', 'employee'), hr = need('admin', 'hr')
  const mgrOrHr = async (u: U, employeeId: string) => HR_ROLES.includes(u.role) || (u.role === 'manager' && !!u.employee_id && u.employee_id !== employeeId && (await isManagerOf(u.employee_id, employeeId)))
  // ---- cycles ----
  app.get('/api/review-cycles', act, async (_q, res) => { res.json((await pool.query("SELECT c.id,c.name,c.start_date,c.end_date,c.status,(SELECT count(*)::int FROM reviews r WHERE r.cycle_id=c.id) AS reviews,(SELECT count(*)::int FROM reviews r WHERE r.cycle_id=c.id AND r.status='completed') AS completed FROM review_cycles c WHERE c.account_id=$1 ORDER BY c.start_date DESC", [me(res).account_id])).rows) })
  app.post('/api/review-cycles', hr, async (req, res) => {
    const u = me(res), b = z.object({ name: text(80).min(3), startDate: dateStr, endDate: dateStr }).parse(req.body); if (b.endDate <= b.startDate) throw new HttpError(400, 'The cycle must end after it starts')
    const r = (await pool.query('INSERT INTO review_cycles(account_id,name,start_date,end_date) VALUES($1,$2,$3,$4) RETURNING id', [u.account_id, b.name, b.startDate, b.endDate])).rows[0]; await audit(pool, u, 'cycle.create', 'review_cycle', r.id, b); res.status(201).json(r)
  })
  // Opening a cycle starts a review for every current employee (those hired at least a month before the cycle ends).
  app.post('/api/review-cycles/:id/open', hr, async (req, res) => {
    const u = me(res), id = uuid.parse(req.params.id)
    const n = await tx(async c => {
      const cy = (await c.query("SELECT * FROM review_cycles WHERE id=$1 AND account_id=$2 AND status='draft' FOR UPDATE", [id, u.account_id])).rows[0]; if (!cy) throw new HttpError(404, 'Only a draft cycle can be opened')
      const r = await c.query("INSERT INTO reviews(account_id,cycle_id,employee_id,manager_id) SELECT $1,$2,e.id,e.manager_id FROM employees e WHERE e.account_id=$1 AND e.status IN ('active','probation') AND e.hire_date<=$3::date - 30 ON CONFLICT DO NOTHING", [u.account_id, id, cy.end_date]); await c.query("UPDATE review_cycles SET status='open' WHERE id=$1", [id]); await audit(c, u, 'cycle.open', 'review_cycle', id, { reviews: r.rowCount }); return r.rowCount ?? 0
    })
    const us = (await pool.query("SELECT u.id FROM users u JOIN reviews r ON r.employee_id=u.employee_id WHERE r.cycle_id=$1 AND u.active", [id])).rows.map(x => x.id as string); await pushNotification(pool, us, 'Your performance review is open', 'Write your self-review in Performance.', '#/performance'); res.json({ reviews: n })
  })
  app.post('/api/review-cycles/:id/close', hr, async (req, res) => { const u = me(res), r = await pool.query("UPDATE review_cycles SET status='closed' WHERE id=$1 AND account_id=$2 AND status='open' RETURNING id", [uuid.parse(req.params.id), u.account_id]); if (!r.rowCount) throw new HttpError(404, 'Not an open cycle'); await audit(pool, u, 'cycle.close', 'review_cycle', String(req.params.id)); res.json({ ok: true }) })
  // ---- reviews: self first, then the manager ----
  app.get('/api/reviews', act, async (req, res) => {
    const u = me(res), q = z.object({ cycleId: uuid.optional(), employeeId: uuid.optional() }).parse(req.query), vis = await visibleEmployeeIds(u)
    res.json((await pool.query(`SELECT r.id,r.cycle_id,c.name AS cycle,r.employee_id,e.first_name||' '||e.last_name AS employee,e.employee_no,r.status,r.self_rating,r.self_comment,
      CASE WHEN r.status='completed' OR $4::boolean OR $5::uuid=r.manager_id THEN r.mgr_rating END AS mgr_rating,CASE WHEN r.status='completed' OR $4::boolean OR $5::uuid=r.manager_id THEN r.mgr_comment END AS mgr_comment,r.completed_at,r.acknowledged_at,m.first_name||' '||m.last_name AS manager
      FROM reviews r JOIN review_cycles c ON c.id=r.cycle_id JOIN employees e ON e.id=r.employee_id LEFT JOIN employees m ON m.id=r.manager_id WHERE r.account_id=$1 AND ($2::uuid IS NULL OR r.cycle_id=$2) AND ($3::uuid IS NULL OR r.employee_id=$3) AND ($6::uuid[] IS NULL OR r.employee_id=ANY($6)) ORDER BY c.start_date DESC,e.first_name LIMIT 500`,
      [u.account_id, q.cycleId ?? null, q.employeeId ?? null, HR_ROLES.includes(u.role), u.employee_id, vis])).rows)
  })
  app.put('/api/reviews/:id/self', act, async (req, res) => {
    const u = me(res), b = z.object({ rating: z.number().int().min(1).max(5), comment: text(2000).min(3) }).parse(req.body), r = (await pool.query("SELECT r.*,c.status AS cycle_status FROM reviews r JOIN review_cycles c ON c.id=r.cycle_id WHERE r.id=$1 AND r.account_id=$2", [uuid.parse(req.params.id), u.account_id])).rows[0]
    if (!r || r.employee_id !== u.employee_id) throw new HttpError(404, 'Review not found'); if (r.cycle_status !== 'open') throw new HttpError(400, 'This review cycle is not open'); if (r.status === 'completed') throw new HttpError(400, 'This review is complete')
    await pool.query("UPDATE reviews SET self_rating=$2,self_comment=$3,status='manager' WHERE id=$1", [r.id, b.rating, b.comment]); const who = r.manager_id ? (await pool.query('SELECT id FROM users WHERE employee_id=$1 AND active', [r.manager_id])).rows.map(x => x.id as string) : []; await pushNotification(pool, who, 'A self-review is ready for you', 'Open Performance to write your assessment.', '#/performance'); res.json({ ok: true })
  })
  app.put('/api/reviews/:id/manager', need('admin', 'hr', 'manager'), async (req, res) => {
    const u = me(res), b = z.object({ rating: z.number().int().min(1).max(5), comment: text(2000).min(3) }).parse(req.body), r = (await pool.query("SELECT r.*,c.status AS cycle_status FROM reviews r JOIN review_cycles c ON c.id=r.cycle_id WHERE r.id=$1 AND r.account_id=$2", [uuid.parse(req.params.id), u.account_id])).rows[0]; if (!r) throw new HttpError(404, 'Review not found')
    if (u.employee_id === r.employee_id) throw new HttpError(403, 'Someone else must assess you'); if (!(await mgrOrHr(u, r.employee_id))) throw new HttpError(403, 'You are not this person\'s manager'); if (r.cycle_status !== 'open') throw new HttpError(400, 'This review cycle is not open'); if (r.status === 'self') throw new HttpError(400, 'Wait for the employee to write their self-review first')
    await pool.query("UPDATE reviews SET mgr_rating=$2,mgr_comment=$3,status='completed',completed_at=now(),manager_id=COALESCE(manager_id,$4) WHERE id=$1", [r.id, b.rating, b.comment, u.employee_id]); await audit(pool, u, 'review.complete', 'employee', r.employee_id, { rating: b.rating })
    const us = (await pool.query('SELECT id FROM users WHERE employee_id=$1 AND active', [r.employee_id])).rows.map(x => x.id as string); await pushNotification(pool, us, 'Your performance review is ready', 'Open Performance to read it and acknowledge.', '#/performance'); res.json({ ok: true })
  })
  app.post('/api/reviews/:id/acknowledge', act, async (req, res) => { const u = me(res), r = await pool.query("UPDATE reviews SET acknowledged_at=now() WHERE id=$1 AND account_id=$2 AND employee_id=$3 AND status='completed' AND acknowledged_at IS NULL RETURNING id", [uuid.parse(req.params.id), u.account_id, u.employee_id]); if (!r.rowCount) throw new HttpError(404, 'Nothing to acknowledge'); res.json({ ok: true }) })
  // ---- objectives ----
  app.get('/api/objectives', act, async (req, res) => {
    const u = me(res), q = z.object({ employeeId: uuid.optional(), cycleId: uuid.optional() }).parse(req.query), id = q.employeeId ?? u.employee_id; if (!id) throw new HttpError(400, 'Choose an employee'); await employeeOf(u, id)
    res.json((await pool.query('SELECT o.id,o.cycle_id,c.name AS cycle,o.title,o.description,o.weight,o.progress FROM objectives o JOIN review_cycles c ON c.id=o.cycle_id WHERE o.employee_id=$1 AND ($2::uuid IS NULL OR o.cycle_id=$2) ORDER BY c.start_date DESC,o.created_at', [id, q.cycleId ?? null])).rows)
  })
  app.post('/api/objectives', act, async (req, res) => {
    const u = me(res), b = z.object({ employeeId: uuid.optional(), cycleId: uuid, title: text(160).min(3), description: text(1000).optional(), weight: z.number().int().min(1).max(100).default(10) }).parse(req.body), id = b.employeeId ?? u.employee_id
    if (!id) throw new HttpError(400, 'Choose an employee'); await employeeOf(u, id); if (id !== u.employee_id && !(await mgrOrHr(u, id))) throw new HttpError(403, 'Only the employee, their manager or HR can set objectives')
    if (!(await pool.query("SELECT 1 FROM review_cycles WHERE id=$1 AND account_id=$2 AND status<>'closed'", [b.cycleId, u.account_id])).rowCount) throw new HttpError(404, 'Choose a cycle that is not closed')
    const r = (await pool.query('INSERT INTO objectives(account_id,employee_id,cycle_id,title,description,weight,created_by) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id', [u.account_id, id, b.cycleId, b.title, b.description ?? null, b.weight, u.id])).rows[0]; res.status(201).json(r)
  })
  app.patch('/api/objectives/:id', act, async (req, res) => {
    const u = me(res), o = (await pool.query('SELECT * FROM objectives WHERE id=$1 AND account_id=$2', [uuid.parse(req.params.id), u.account_id])).rows[0]; if (!o) throw new HttpError(404, 'Objective not found'); if (o.employee_id !== u.employee_id && !(await mgrOrHr(u, o.employee_id))) throw new HttpError(403, 'You cannot change this')
    const b = z.object({ progress: z.number().int().min(0).max(100).optional(), title: text(160).min(3).optional(), weight: z.number().int().min(1).max(100).optional() }).parse(req.body); await pool.query('UPDATE objectives SET progress=COALESCE($2,progress),title=COALESCE($3,title),weight=COALESCE($4,weight) WHERE id=$1', [o.id, b.progress ?? null, b.title ?? null, b.weight ?? null]); res.json({ ok: true })
  })
  app.delete('/api/objectives/:id', need('admin', 'hr', 'manager'), async (req, res) => { const u = me(res), o = (await pool.query('SELECT * FROM objectives WHERE id=$1 AND account_id=$2', [uuid.parse(req.params.id), u.account_id])).rows[0]; if (!o) throw new HttpError(404, 'Objective not found'); if (!(await mgrOrHr(u, o.employee_id))) throw new HttpError(403, 'You cannot remove this'); await pool.query('DELETE FROM objectives WHERE id=$1', [o.id]); res.json({ ok: true }) })
  // ---- feedback: anyone may praise or advise a colleague; the person, their managers and HR read it ----
  app.post('/api/feedback', act, async (req, res) => {
    const u = me(res), b = z.object({ employeeId: uuid, kind: z.enum(['praise', 'development']), body: text(1000).min(5) }).parse(req.body); if (!u.employee_id) throw new HttpError(400, 'Your login is not linked to an employee record'); if (b.employeeId === u.employee_id) throw new HttpError(400, 'Write feedback for a colleague')
    if (!(await pool.query("SELECT 1 FROM employees WHERE id=$1 AND account_id=$2 AND status<>'exited'", [b.employeeId, u.account_id])).rowCount) throw new HttpError(404, 'Employee not found')
    await pool.query('INSERT INTO feedback(account_id,employee_id,from_employee_id,kind,body) VALUES($1,$2,$3,$4,$5)', [u.account_id, b.employeeId, u.employee_id, b.kind, b.body]); const us = (await pool.query('SELECT id FROM users WHERE employee_id=$1 AND active', [b.employeeId])).rows.map(x => x.id as string); await pushNotification(pool, us, b.kind === 'praise' ? 'A colleague recognised your work' : 'You have new feedback', null, '#/performance'); res.status(201).json({ ok: true })
  })
  app.get('/api/feedback', act, async (req, res) => {
    const u = me(res), q = z.object({ employeeId: uuid.optional() }).parse(req.query), id = q.employeeId ?? u.employee_id; if (!id) throw new HttpError(400, 'Choose an employee'); await employeeOf(u, id); if (id !== u.employee_id && !(await mgrOrHr(u, id))) throw new HttpError(403, 'You cannot read this')
    res.json((await pool.query("SELECT f.id,f.kind,f.body,f.created_at,e.first_name||' '||e.last_name AS from_name FROM feedback f LEFT JOIN employees e ON e.id=f.from_employee_id WHERE f.employee_id=$1 ORDER BY f.created_at DESC LIMIT 100", [id])).rows)
  })
  // ---- skills, training, development plans ----
  app.get('/api/employees/:id/skills', act, async (req, res) => { const u = me(res), id = uuid.parse(req.params.id); await employeeOf(u, id); res.json((await pool.query('SELECT skill,level FROM skills WHERE employee_id=$1 ORDER BY skill', [id])).rows) })
  app.put('/api/employees/:id/skills', act, async (req, res) => {
    const u = me(res), id = uuid.parse(req.params.id); await employeeOf(u, id); if (id !== u.employee_id && !(await mgrOrHr(u, id))) throw new HttpError(403, 'You cannot change this'); const b = z.object({ skills: z.array(z.object({ skill: text(60).min(2), level: z.number().int().min(1).max(5) })).max(60) }).parse(req.body)
    await tx(async c => { await c.query('DELETE FROM skills WHERE employee_id=$1', [id]); for (const s of b.skills) await c.query('INSERT INTO skills(account_id,employee_id,skill,level) VALUES($1,$2,$3,$4) ON CONFLICT (employee_id,skill) DO UPDATE SET level=$4', [u.account_id, id, s.skill, s.level]) }); res.json({ ok: true })
  })
  app.get('/api/employees/:id/training', act, async (req, res) => {
    const u = me(res), id = uuid.parse(req.params.id); await employeeOf(u, id); const cost = PAY_ROLES.includes(u.role) || u.employee_id === id
    res.json((await pool.query('SELECT id,title,provider,on_date,hours,certificate,cost FROM training_records WHERE employee_id=$1 ORDER BY on_date DESC', [id])).rows.map(r => ({ ...r, cost: cost ? r.cost : null })))
  })
  app.post('/api/employees/:id/training', need('admin', 'hr', 'manager'), async (req, res) => {
    const u = me(res), id = uuid.parse(req.params.id); await employeeOf(u, id); if (!(await mgrOrHr(u, id))) throw new HttpError(403, 'You are not this person\'s manager'); const b = z.object({ title: text(120).min(2), provider: text(80).optional(), onDate: dateStr, hours: z.number().min(0).max(1000).optional(), cost: z.number().min(0).max(1e8).optional(), certificate: text(120).optional() }).parse(req.body)
    const r = (await pool.query('INSERT INTO training_records(account_id,employee_id,title,provider,on_date,hours,cost,certificate,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id', [u.account_id, id, b.title, b.provider ?? null, b.onDate, b.hours ?? null, b.cost ?? null, b.certificate ?? null, u.id])).rows[0]; res.status(201).json(r)
  })
  app.get('/api/employees/:id/plans', act, async (req, res) => { const u = me(res), id = uuid.parse(req.params.id); await employeeOf(u, id); res.json((await pool.query('SELECT id,goal,action,due_date,status FROM development_plans WHERE employee_id=$1 ORDER BY due_date NULLS LAST', [id])).rows) })
  app.post('/api/employees/:id/plans', act, async (req, res) => {
    const u = me(res), id = uuid.parse(req.params.id); await employeeOf(u, id); if (id !== u.employee_id && !(await mgrOrHr(u, id))) throw new HttpError(403, 'You cannot add to this plan'); const b = z.object({ goal: text(200).min(3), action: text(500).optional(), dueDate: dateStr.nullable().optional() }).parse(req.body)
    const r = (await pool.query('INSERT INTO development_plans(account_id,employee_id,goal,action,due_date,created_by) VALUES($1,$2,$3,$4,$5,$6) RETURNING id', [u.account_id, id, b.goal, b.action ?? null, b.dueDate ?? null, u.id])).rows[0]; res.status(201).json(r)
  })
  app.patch('/api/plans/:id', act, async (req, res) => { const u = me(res), p = (await pool.query('SELECT * FROM development_plans WHERE id=$1 AND account_id=$2', [uuid.parse(req.params.id), u.account_id])).rows[0]; if (!p) throw new HttpError(404, 'Plan not found'); if (p.employee_id !== u.employee_id && !(await mgrOrHr(u, p.employee_id))) throw new HttpError(403, 'You cannot change this'); const b = z.object({ status: z.enum(['planned', 'in_progress', 'done']) }).parse(req.body); await pool.query('UPDATE development_plans SET status=$2 WHERE id=$1', [p.id, b.status]); res.json({ ok: true }) })
}
