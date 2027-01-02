import type { Express } from 'express'
import { z } from 'zod'
import { pool, tx } from './db.js'
import { HttpError, me, need, audit, assertEmployeeSlot, pushNotification } from './core.js'
import { dateStr } from './time.js'
import { nextEmployeeNo, startChecklist, addMonthsTo } from './employees.js'

const uuid = z.string().uuid()
const text = (n: number) => z.string().trim().max(n)
const iso = (d: any) => (d ? String(d instanceof Date ? d.toISOString() : d).slice(0, 10) : null)
const STAGES = ['applied', 'screening', 'interview', 'offer', 'hired', 'rejected'] as const

/** Hiring: vacancies, applicants through their stages, interviews with feedback, offers, and turning an accepted offer into an employee with onboarding. */
export function registerRecruitment(app: Express, notifyIt: (accountId: string, subject: string, body: string, ctx?: { employeeId: string; kind: 'onboarding' | 'offboarding' }) => Promise<void>) {
  const hr = need('admin', 'hr'), view = need('admin', 'hr', 'manager')
  app.get('/api/vacancies', hr, async (req, res) => {
    const u = me(res), q = z.object({ status: z.enum(['open', 'closed', 'filled']).optional() }).parse(req.query)
    res.json((await pool.query(`SELECT v.id,v.title,v.headcount,v.status,v.closes_on,v.description,d.name AS department,(SELECT count(*)::int FROM applicants a WHERE a.vacancy_id=v.id) AS applicants,(SELECT count(*)::int FROM applicants a WHERE a.vacancy_id=v.id AND a.stage='hired') AS hired,
      (SELECT count(*)::int FROM applicants a WHERE a.vacancy_id=v.id AND a.stage IN ('screening','interview','offer')) AS in_progress FROM vacancies v LEFT JOIN departments d ON d.id=v.department_id WHERE v.account_id=$1 AND ($2::text IS NULL OR v.status=$2) ORDER BY (v.status='open') DESC,v.created_at DESC`, [u.account_id, q.status ?? null])).rows)
  })
  app.post('/api/vacancies', hr, async (req, res) => {
    const u = me(res), b = z.object({ title: text(100).min(3), departmentId: uuid.nullable().optional(), headcount: z.number().int().min(1).max(100).default(1), description: text(3000).optional(), closesOn: dateStr.nullable().optional() }).parse(req.body)
    if (b.departmentId && !(await pool.query('SELECT 1 FROM departments WHERE id=$1 AND account_id=$2', [b.departmentId, u.account_id])).rowCount) throw new HttpError(404, 'Department not found')
    const r = (await pool.query('INSERT INTO vacancies(account_id,title,department_id,headcount,description,closes_on,created_by) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id', [u.account_id, b.title, b.departmentId ?? null, b.headcount, b.description ?? null, b.closesOn ?? null, u.id])).rows[0]; await audit(pool, u, 'vacancy.create', 'vacancy', r.id, { title: b.title }); res.status(201).json(r)
  })
  app.patch('/api/vacancies/:id', hr, async (req, res) => { const u = me(res), b = z.object({ status: z.enum(['open', 'closed', 'filled']).optional(), title: text(100).min(3).optional(), headcount: z.number().int().min(1).max(100).optional(), description: text(3000).optional() }).parse(req.body); const r = await pool.query('UPDATE vacancies SET status=COALESCE($1,status),title=COALESCE($2,title),headcount=COALESCE($3,headcount),description=COALESCE($4,description) WHERE id=$5 AND account_id=$6 RETURNING id', [b.status ?? null, b.title ?? null, b.headcount ?? null, b.description ?? null, uuid.parse(req.params.id), u.account_id]); if (!r.rowCount) throw new HttpError(404, 'Vacancy not found'); res.json({ ok: true }) })

  app.get('/api/applicants', hr, async (req, res) => {
    const u = me(res), q = z.object({ vacancyId: uuid.optional(), stage: z.enum(STAGES).optional() }).parse(req.query)
    res.json((await pool.query(`SELECT a.id,a.vacancy_id,v.title AS vacancy,a.name,a.email,a.phone,a.source,a.stage,a.rating,a.notes,a.rejected_reason,a.employee_id,a.created_at,
      (SELECT json_build_object('id',o.id,'status',o.status,'salary',o.salary,'start_date',o.start_date) FROM offers o WHERE o.applicant_id=a.id ORDER BY o.created_at DESC LIMIT 1) AS offer,(SELECT count(*)::int FROM interviews i WHERE i.applicant_id=a.id AND i.status='scheduled') AS upcoming_interviews
      FROM applicants a JOIN vacancies v ON v.id=a.vacancy_id WHERE a.account_id=$1 AND ($2::uuid IS NULL OR a.vacancy_id=$2) AND ($3::text IS NULL OR a.stage=$3) ORDER BY a.created_at DESC LIMIT 500`, [u.account_id, q.vacancyId ?? null, q.stage ?? null])).rows)
  })
  app.post('/api/applicants', hr, async (req, res) => {
    const u = me(res), b = z.object({ vacancyId: uuid, name: text(120).min(2), email: z.string().trim().email().max(200).optional().or(z.literal('')), phone: text(30).optional(), source: text(60).optional(), notes: text(1000).optional() }).parse(req.body)
    if (!(await pool.query("SELECT 1 FROM vacancies WHERE id=$1 AND account_id=$2 AND status='open'", [b.vacancyId, u.account_id])).rowCount) throw new HttpError(400, 'Choose an open vacancy')
    const r = (await pool.query('INSERT INTO applicants(account_id,vacancy_id,name,email,phone,source,notes) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id', [u.account_id, b.vacancyId, b.name, b.email || null, b.phone ?? null, b.source ?? null, b.notes ?? null])).rows[0]; await audit(pool, u, 'applicant.create', 'applicant', r.id); res.status(201).json(r)
  })
  app.patch('/api/applicants/:id', hr, async (req, res) => {
    const u = me(res), id = uuid.parse(req.params.id), cur = (await pool.query('SELECT * FROM applicants WHERE id=$1 AND account_id=$2', [id, u.account_id])).rows[0]; if (!cur) throw new HttpError(404, 'Applicant not found')
    const b = z.object({ stage: z.enum(STAGES).optional(), rating: z.number().int().min(1).max(5).nullable().optional(), notes: text(1000).optional(), rejectedReason: text(200).optional() }).parse(req.body)
    if (b.stage === 'hired') throw new HttpError(400, 'Use "Hire" so the employee record and onboarding are created'); if (cur.stage === 'hired') throw new HttpError(400, 'This person has already been hired'); if (b.stage === 'rejected' && !b.rejectedReason) throw new HttpError(400, 'Give a reason for declining the applicant')
    await pool.query('UPDATE applicants SET stage=COALESCE($2,stage),rating=CASE WHEN $3 THEN $4 ELSE rating END,notes=COALESCE($5,notes),rejected_reason=COALESCE($6,rejected_reason) WHERE id=$1', [id, b.stage ?? null, 'rating' in b, b.rating ?? null, b.notes ?? null, b.rejectedReason ?? null]); await audit(pool, u, 'applicant.update', 'applicant', id, b); res.json({ ok: true })
  })
  // ---- interviews ----
  app.get('/api/interviews', view, async (req, res) => {
    const u = me(res), q = z.object({ applicantId: uuid.optional() }).parse(req.query)
    res.json((await pool.query(`SELECT i.id,i.applicant_id,a.name AS applicant,v.title AS vacancy,i.scheduled_at,i.mode,i.status,i.score,i.feedback,e.first_name||' '||e.last_name AS interviewer,i.interviewer_id FROM interviews i JOIN applicants a ON a.id=i.applicant_id JOIN vacancies v ON v.id=a.vacancy_id LEFT JOIN employees e ON e.id=i.interviewer_id
      WHERE i.account_id=$1 AND ($2::uuid IS NULL OR i.applicant_id=$2) AND ($3::boolean OR i.interviewer_id=$4) ORDER BY i.scheduled_at DESC LIMIT 200`, [u.account_id, q.applicantId ?? null, ['admin', 'hr'].includes(u.role), u.employee_id])).rows)
  })
  app.post('/api/interviews', hr, async (req, res) => {
    const u = me(res), b = z.object({ applicantId: uuid, scheduledAt: z.string().datetime({ offset: true }), interviewerId: uuid.nullable().optional(), mode: text(40).default('in person') }).parse(req.body)
    const a = (await pool.query("SELECT id,name FROM applicants WHERE id=$1 AND account_id=$2 AND stage NOT IN ('hired','rejected')", [b.applicantId, u.account_id])).rows[0]; if (!a) throw new HttpError(404, 'Applicant not found or already decided')
    if (b.interviewerId && !(await pool.query("SELECT 1 FROM employees WHERE id=$1 AND account_id=$2 AND status<>'exited'", [b.interviewerId, u.account_id])).rowCount) throw new HttpError(404, 'Interviewer not found')
    const r = (await pool.query('INSERT INTO interviews(account_id,applicant_id,scheduled_at,interviewer_id,mode,created_by) VALUES($1,$2,$3,$4,$5,$6) RETURNING id', [u.account_id, b.applicantId, b.scheduledAt, b.interviewerId ?? null, b.mode, u.id])).rows[0]
    await pool.query("UPDATE applicants SET stage='interview' WHERE id=$1 AND stage IN ('applied','screening')", [b.applicantId]); if (b.interviewerId) { const us = (await pool.query('SELECT id FROM users WHERE employee_id=$1 AND active', [b.interviewerId])).rows.map(x => x.id as string); await pushNotification(pool, us, `Interview with ${a.name}`, new Date(b.scheduledAt).toISOString().slice(0, 16).replace('T', ' ') + ' UTC', '#/recruitment') }
    res.status(201).json(r)
  })
  app.patch('/api/interviews/:id', view, async (req, res) => {
    const u = me(res), i = (await pool.query('SELECT * FROM interviews WHERE id=$1 AND account_id=$2', [uuid.parse(req.params.id), u.account_id])).rows[0]; if (!i) throw new HttpError(404, 'Interview not found'); if (!['admin', 'hr'].includes(u.role) && i.interviewer_id !== u.employee_id) throw new HttpError(403, 'You can only write feedback for your own interviews')
    const b = z.object({ feedback: text(2000).optional(), score: z.number().int().min(1).max(5).optional(), status: z.enum(['scheduled', 'done', 'cancelled']).optional() }).parse(req.body)
    await pool.query('UPDATE interviews SET feedback=COALESCE($2,feedback),score=COALESCE($3,score),status=COALESCE($4,status) WHERE id=$1', [i.id, b.feedback ?? null, b.score ?? null, b.status ?? (b.feedback || b.score ? 'done' : null)]); res.json({ ok: true })
  })
  // ---- offers and hiring ----
  app.post('/api/offers', hr, async (req, res) => {
    const u = me(res), b = z.object({ applicantId: uuid, salary: z.number().positive().max(1e8), startDate: dateStr, employmentType: z.enum(['permanent', 'contract', 'casual', 'intern']).default('permanent'), positionId: uuid.nullable().optional(), departmentId: uuid.nullable().optional(), managerId: uuid.nullable().optional() }).parse(req.body)
    if (!(await pool.query("SELECT 1 FROM applicants WHERE id=$1 AND account_id=$2 AND stage NOT IN ('hired','rejected')", [b.applicantId, u.account_id])).rowCount) throw new HttpError(404, 'Applicant not found or already decided')
    const r = (await pool.query('INSERT INTO offers(account_id,applicant_id,salary,start_date,employment_type,position_id,department_id,manager_id,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id', [u.account_id, b.applicantId, b.salary, b.startDate, b.employmentType, b.positionId ?? null, b.departmentId ?? null, b.managerId ?? null, u.id])).rows[0]
    await pool.query("UPDATE applicants SET stage='offer' WHERE id=$1", [b.applicantId]); await audit(pool, u, 'offer.create', 'applicant', b.applicantId, { salary: b.salary }); res.status(201).json(r)
  })
  app.patch('/api/offers/:id', hr, async (req, res) => { const u = me(res), b = z.object({ status: z.enum(['sent', 'accepted', 'declined']) }).parse(req.body); const r = await pool.query("UPDATE offers SET status=$2 WHERE id=$1 AND account_id=$3 AND status IN ('draft','sent') RETURNING applicant_id", [uuid.parse(req.params.id), b.status, u.account_id]); if (!r.rowCount) throw new HttpError(404, 'Offer not found or already settled'); if (b.status === 'declined') await pool.query("UPDATE applicants SET stage='rejected',rejected_reason='Declined our offer' WHERE id=$1", [r.rows[0].applicant_id]); await audit(pool, u, 'offer.' + b.status, 'applicant', r.rows[0].applicant_id); res.json({ ok: true }) })
  app.post('/api/applicants/:id/hire', hr, async (req, res) => {
    const u = me(res), id = uuid.parse(req.params.id), b = z.object({ contractEnd: dateStr.nullable().optional(), probationMonths: z.number().int().min(0).max(12).default(3) }).parse(req.body)
    const out = await tx(async c => {
      const a = (await c.query("SELECT a.*,v.id AS vid FROM applicants a JOIN vacancies v ON v.id=a.vacancy_id WHERE a.id=$1 AND a.account_id=$2 FOR UPDATE OF a", [id, u.account_id])).rows[0]; if (!a) throw new HttpError(404, 'Applicant not found'); if (a.stage === 'hired') throw new HttpError(409, 'Already hired')
      const o = (await c.query("SELECT * FROM offers WHERE applicant_id=$1 AND status='accepted' ORDER BY created_at DESC LIMIT 1", [id])).rows[0]; if (!o) throw new HttpError(400, 'Record an accepted offer first')
      if (o.employment_type === 'contract' && !b.contractEnd) throw new HttpError(400, 'A fixed-term contract needs an end date'); await assertEmployeeSlot(u.account_id, c)
      const parts = String(a.name).trim().split(/\s+/), first = parts[0], last = parts.slice(1).join(' ') || parts[0], no = await nextEmployeeNo(c, u.account_id), hire = iso(o.start_date)!, probation = b.probationMonths > 0 && o.employment_type !== 'casual' ? addMonthsTo(hire, b.probationMonths) : null
      const shift = (await c.query('SELECT id FROM shifts WHERE account_id=$1 ORDER BY name LIMIT 1', [u.account_id])).rows[0]?.id ?? null
      const e = (await c.query(`INSERT INTO employees(account_id,employee_no,first_name,last_name,work_email,personal_email,phone,department_id,position_id,manager_id,shift_id,employment_type,status,hire_date,probation_end,base_salary) VALUES($1,$2,$3,$4,NULL,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
        [u.account_id, no, first, last, a.email, a.phone, o.department_id, o.position_id, o.manager_id, shift, o.employment_type, probation ? 'probation' : 'active', hire, probation, o.salary])).rows[0]
      await c.query("INSERT INTO employment_events(account_id,employee_id,kind,effective_date,detail,created_by) VALUES($1,$2,'hire',$3,$4,$5)", [u.account_id, e.id, hire, JSON.stringify({ salary: Number(o.salary), type: o.employment_type, from_applicant: id }), u.id])
      if (o.employment_type !== 'permanent') await c.query('INSERT INTO contracts(account_id,employee_id,kind,start_date,end_date,created_by) VALUES($1,$2,$3,$4,$5,$6)', [u.account_id, e.id, o.employment_type === 'contract' ? 'fixed_term' : o.employment_type === 'intern' ? 'internship' : 'casual', hire, b.contractEnd ?? null, u.id])
      if (o.manager_id) await c.query("UPDATE users SET role='manager' WHERE employee_id=$1 AND role='employee'", [o.manager_id])
      await startChecklist(c, u.account_id, e.id, 'onboarding', hire); await c.query("UPDATE applicants SET stage='hired',employee_id=$2 WHERE id=$1", [id, e.id])
      const hired = (await c.query("SELECT count(*)::int AS n FROM applicants WHERE vacancy_id=$1 AND stage='hired'", [a.vid])).rows[0].n, hc = (await c.query('SELECT headcount FROM vacancies WHERE id=$1', [a.vid])).rows[0].headcount; if (hired >= hc) await c.query("UPDATE vacancies SET status='filled' WHERE id=$1", [a.vid])
      await audit(c, u, 'applicant.hire', 'employee', e.id, { employee_no: no }); return { employeeId: e.id as string, employee_no: no, name: a.name as string, hire }
    })
    notifyIt(u.account_id, `New starter: ${out.name}`, `${out.name} starts on ${out.hire}. Please prepare equipment and system accounts.`, { employeeId: out.employeeId, kind: 'onboarding' }).catch(() => undefined); res.status(201).json(out)
  })
}
