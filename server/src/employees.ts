import type { Express } from 'express'
import { z } from 'zod'
import { pool, tx, type Q } from './db.js'
import { HttpError, me, need, audit, assertEmployeeSlot, visibleEmployeeIds, employeeOf, isManagerOf, pushNotification, PAY_ROLES, HR_ROLES, type U } from './core.js'
import { encrypt, decrypt } from './secrets.js'
import { dateStr } from './time.js'

const uuid = z.string().uuid()
const text = (n: number) => z.string().trim().max(n)
const opt = (n: number) => text(n).optional().transform(v => (v ? v : null))
const iso = (d: any) => (d ? String(d instanceof Date ? d.toISOString() : d).slice(0, 10) : null)
const last = (s: string | null | undefined, n: number) => (s ? s.replace(/\s/g, '').slice(-n) : null)
export const addMonthsTo = (d: string, m: number) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCMonth(x.getUTCMonth() + m); return x.toISOString().slice(0, 10) }

const JOIN = `FROM employees e LEFT JOIN departments d ON d.id=e.department_id LEFT JOIN positions p ON p.id=e.position_id LEFT JOIN locations l ON l.id=e.location_id LEFT JOIN employees m ON m.id=e.manager_id LEFT JOIN shifts s ON s.id=e.shift_id`
const COLS = `e.id,e.employee_no,e.first_name,e.last_name,e.other_names,e.work_email,e.phone,e.employment_type,e.status,e.hire_date,e.probation_end,e.exit_date,e.notice_given_on,e.exit_reason,e.department_id,d.name AS department,e.position_id,p.title AS position,e.location_id,l.name AS location,e.manager_id,m.first_name||' '||m.last_name AS manager,e.shift_id,s.name AS shift,
  EXISTS (SELECT 1 FROM users x WHERE x.employee_id=e.id AND x.active) AS has_login`

/** What this person may see of one employee record. Pay, identity numbers and health or disciplinary details are limited by role. */
export function shape(u: U, r: any) {
  const self = u.employee_id === r.id, hrAll = HR_ROLES.includes(u.role), payAll = PAY_ROLES.includes(u.role)
  const out: any = { id: r.id, employee_no: r.employee_no, first_name: r.first_name, last_name: r.last_name, name: `${r.first_name} ${r.last_name}`, work_email: r.work_email, phone: r.phone, employment_type: r.employment_type, status: r.status, hire_date: iso(r.hire_date), probation_end: iso(r.probation_end), exit_date: iso(r.exit_date),
    department_id: r.department_id, department: r.department, position_id: r.position_id, position: r.position, location_id: r.location_id, location: r.location, manager_id: r.manager_id, manager: r.manager, shift_id: r.shift_id, shift: r.shift, has_login: r.has_login }
  if (hrAll || self || u.role === 'auditor') { out.other_names = r.other_names; out.notice_given_on = iso(r.notice_given_on); out.exit_reason = r.exit_reason }
  if (hrAll || self) { out.dob = iso(r.dob); out.gender = r.gender; out.marital_status = r.marital_status; out.nationality = r.nationality; out.personal_email = r.personal_email; out.address = r.address; out.emergency = { name: r.emergency_name, phone: r.emergency_phone, relation: r.emergency_relation } }
  if (u.role === 'manager' && !self) out.emergency = { name: r.emergency_name, phone: r.emergency_phone, relation: r.emergency_relation }
  if (payAll || self) { out.base_salary = Number(r.base_salary); out.national_id_last3 = r.national_id_last3; out.bank_name = r.bank_name; out.bank_branch = r.bank_branch; out.bank_last4 = r.bank_last4; out.has_kra_pin = !!r.kra_pin_enc; out.has_nssf_no = !!r.nssf_no_enc; out.has_sha_no = !!r.sha_no_enc; out.has_national_id = !!r.national_id_enc; out.has_bank_account = !!r.bank_account_enc }
  if (hrAll || self) out.has_health_notes = !!r.health_notes_enc
  return out
}
export async function loadEmployee(q: Q, accountId: string, id: string) { return (await q.query(`SELECT e.*,${COLS.replace('e.id,', '')} ${JOIN} WHERE e.id=$1 AND e.account_id=$2`, [id, accountId])).rows[0] }

/** Copies the company checklist into tasks for this person. Due dates are counted from the start date (onboarding) or the last day (offboarding). */
export async function startChecklist(q: Q, accountId: string, employeeId: string, kind: 'onboarding' | 'offboarding', anchor: string) {
  if ((await q.query('SELECT 1 FROM employee_tasks WHERE employee_id=$1 AND kind=$2 LIMIT 1', [employeeId, kind])).rowCount) return 0
  const items = ((await q.query('SELECT items FROM checklist_templates WHERE account_id=$1 AND kind=$2', [accountId, kind])).rows[0]?.items ?? []) as { title: string; owner: string; due_days: number }[]
  let n = 0; for (const [i, it] of items.entries()) { const d = new Date(anchor + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + Number(it.due_days ?? 0)); await q.query('INSERT INTO employee_tasks(account_id,employee_id,kind,title,owner_role,due_date,sort) VALUES($1,$2,$3,$4,$5,$6,$7)', [accountId, employeeId, kind, it.title, it.owner, d.toISOString().slice(0, 10), i]); n++ }
  return n
}
/** Once the last day has come: the login is switched off, recurring pay items end, and the person stops being anyone's manager. */
export async function finishExit(q: Q, _accountId: string, employeeId: string) {
  await q.query("UPDATE employees SET status='exited' WHERE id=$1 AND status<>'exited'", [employeeId]); await q.query('UPDATE users SET active=false WHERE employee_id=$1', [employeeId]); await q.query('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE employee_id=$1)', [employeeId])
  await q.query('UPDATE employee_pay_items SET end_date=current_date WHERE employee_id=$1 AND (end_date IS NULL OR end_date>current_date)', [employeeId]); await q.query("UPDATE leave_requests SET status='cancelled' WHERE employee_id=$1 AND status='pending'", [employeeId])
  await q.query('UPDATE departments SET head_employee_id=NULL WHERE head_employee_id=$1', [employeeId]); await q.query('UPDATE employees SET manager_id=NULL WHERE manager_id=$1', [employeeId])
}
export async function nextEmployeeNo(c: Q, accountId: string) {
  const st = (await c.query('UPDATE accounts SET employee_seq=employee_seq+1 WHERE id=$1 RETURNING employee_seq', [accountId])).rows[0], cfg = (await c.query('SELECT employee_prefix,employee_pad FROM account_settings WHERE account_id=$1', [accountId])).rows[0]
  return `${cfg.employee_prefix}${String(st.employee_seq).padStart(cfg.employee_pad, '0')}`
}

export function registerEmployees(app: Express, notifyIt: (accountId: string, subject: string, body: string, ctx?: { employeeId: string; kind: 'onboarding' | 'offboarding' }) => Promise<void>) {
  const read = need('admin', 'hr', 'payroll', 'finance', 'manager', 'employee', 'auditor'), hr = need('admin', 'hr'), people = need('admin', 'hr', 'payroll', 'finance', 'manager', 'auditor')
  const ref = async (q: Q, accountId: string, b: { departmentId?: string | null; positionId?: string | null; locationId?: string | null; managerId?: string | null; shiftId?: string | null }, selfId?: string) => {
    const chk = async (tbl: string, id: string | null | undefined, what: string) => { if (id && !(await q.query(`SELECT 1 FROM ${tbl} WHERE id=$1 AND account_id=$2`, [id, accountId])).rowCount) throw new HttpError(404, `${what} not found`) }
    await chk('departments', b.departmentId, 'Department'); await chk('positions', b.positionId, 'Job title'); await chk('locations', b.locationId, 'Location'); await chk('shifts', b.shiftId, 'Shift')
    if (b.managerId) {
      if (!(await q.query("SELECT 1 FROM employees WHERE id=$1 AND account_id=$2 AND status<>'exited'", [b.managerId, accountId])).rowCount) throw new HttpError(404, 'Manager not found')
      if (selfId && (b.managerId === selfId || (await isManagerOf(selfId, b.managerId, q)))) throw new HttpError(400, 'That would make a reporting loop: this person is above the chosen manager')
    }
  }
  const promoteManager = async (q: Q, managerId: string | null | undefined) => { if (managerId) await q.query("UPDATE users SET role='manager' WHERE employee_id=$1 AND role='employee'", [managerId]) }
  const event = (q: Q, u: U, employeeId: string, kind: string, effective: string, detail: object) => q.query('INSERT INTO employment_events(account_id,employee_id,kind,effective_date,detail,created_by) VALUES($1,$2,$3,$4,$5,$6)', [u.account_id, employeeId, kind, effective, JSON.stringify(detail), u.id])
  const ident = z.object({ nationalId: opt(30), kraPin: opt(20), nssfNo: opt(30), shaNo: opt(30), bankName: opt(80), bankBranch: opt(80), bankAccount: opt(40), healthNotes: opt(1000) })

  app.get('/api/employees', people, async (req, res) => {
    const u = me(res), q = z.object({ q: z.string().max(60).optional(), status: z.string().max(20).optional(), departmentId: uuid.optional(), managerId: uuid.optional(), limit: z.coerce.number().int().min(1).max(2000).catch(500) }).parse(req.query), vis = await visibleEmployeeIds(u)
    const like = q.q ? '%' + q.q.replace(/[\\%_]/g, m => '\\' + m) + '%' : null
    const rows = (await pool.query(`SELECT e.*,${COLS.replace('e.id,', '')} ${JOIN} WHERE e.account_id=$1 AND ($2::text IS NULL OR e.status=$2) AND ($2::text IS NOT NULL OR e.status<>'exited') AND ($3::uuid IS NULL OR e.department_id=$3) AND ($4::uuid IS NULL OR e.manager_id=$4) AND ($5::uuid[] IS NULL OR e.id=ANY($5)) AND ($6::text IS NULL OR e.first_name ILIKE $6 OR e.last_name ILIKE $6 OR e.employee_no ILIKE $6) ORDER BY e.first_name,e.last_name LIMIT $7`,
      [u.account_id, q.status ?? null, q.departmentId ?? null, q.managerId ?? null, vis, like, q.limit])).rows
    res.json(rows.map(r => { const s = shape(u, r); return { id: s.id, employee_no: s.employee_no, name: s.name, first_name: s.first_name, last_name: s.last_name, work_email: s.work_email, phone: s.phone, department: s.department, position: s.position, location: s.location, manager: s.manager, status: s.status, employment_type: s.employment_type, hire_date: s.hire_date, has_login: s.has_login, ...(PAY_ROLES.includes(u.role) ? { base_salary: s.base_salary } : {}) } }))
  })
  // Everyone in the company, names and titles only (for the company directory and pickers).
  app.get('/api/directory', read, async (_q, res) => { res.json((await pool.query(`SELECT e.id,e.first_name||' '||e.last_name AS name,p.title AS position,d.name AS department,e.work_email,e.phone FROM employees e LEFT JOIN positions p ON p.id=e.position_id LEFT JOIN departments d ON d.id=e.department_id WHERE e.account_id=$1 AND e.status<>'exited' ORDER BY e.first_name,e.last_name`, [me(res).account_id])).rows) })

  app.post('/api/employees', hr, async (req, res) => {
    const u = me(res), b = z.object({ firstName: text(80).min(1), lastName: text(80).min(1), otherNames: opt(80), workEmail: z.string().trim().toLowerCase().email().max(200).optional().or(z.literal('')).transform(v => v || null), personalEmail: z.string().trim().toLowerCase().email().max(200).optional().or(z.literal('')).transform(v => v || null), phone: opt(30),
      dob: dateStr.nullable().optional(), gender: z.enum(['female', 'male', 'other']).nullable().optional(), maritalStatus: opt(30), nationality: opt(60), address: opt(300), emergencyName: opt(120), emergencyPhone: opt(30), emergencyRelation: opt(60),
      departmentId: uuid.nullable().optional(), positionId: uuid.nullable().optional(), locationId: uuid.nullable().optional(), managerId: uuid.nullable().optional(), shiftId: uuid.nullable().optional(), employmentType: z.enum(['permanent', 'contract', 'casual', 'intern']).default('permanent'),
      hireDate: dateStr.optional(), probationMonths: z.number().int().min(0).max(12).default(3), baseSalary: z.number().min(0).max(1e8).default(0), startOnboarding: z.boolean().default(true), contractEnd: dateStr.nullable().optional() }).merge(ident).parse(req.body)
    const hire = b.hireDate ?? new Date().toISOString().slice(0, 10)
    if (b.employmentType === 'contract' && !b.contractEnd) throw new HttpError(400, 'A fixed-term contract needs an end date')
    const out = await tx(async c => {
      await assertEmployeeSlot(u.account_id, c); await ref(c, u.account_id, b)
      const no = await nextEmployeeNo(c, u.account_id), probation = b.probationMonths > 0 && b.employmentType !== 'casual' ? addMonthsTo(hire, b.probationMonths) : null
      const shift = b.shiftId ?? (await c.query('SELECT id FROM shifts WHERE account_id=$1 ORDER BY name LIMIT 1', [u.account_id])).rows[0]?.id ?? null
      const e = (await c.query(`INSERT INTO employees(account_id,employee_no,first_name,last_name,other_names,work_email,personal_email,phone,dob,gender,marital_status,nationality,address,emergency_name,emergency_phone,emergency_relation,department_id,position_id,location_id,manager_id,shift_id,employment_type,status,hire_date,probation_end,base_salary,
        national_id_enc,national_id_last3,kra_pin_enc,nssf_no_enc,sha_no_enc,bank_name,bank_branch,bank_account_enc,bank_last4,health_notes_enc) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36) RETURNING id`,
        [u.account_id, no, b.firstName, b.lastName, b.otherNames, b.workEmail, b.personalEmail, b.phone, b.dob ?? null, b.gender ?? null, b.maritalStatus, b.nationality, b.address, b.emergencyName, b.emergencyPhone, b.emergencyRelation, b.departmentId ?? null, b.positionId ?? null, b.locationId ?? null, b.managerId ?? null, shift, b.employmentType, probation ? 'probation' : 'active', hire, probation, b.baseSalary,
          b.nationalId ? encrypt(b.nationalId) : null, last(b.nationalId, 3), b.kraPin ? encrypt(b.kraPin) : null, b.nssfNo ? encrypt(b.nssfNo) : null, b.shaNo ? encrypt(b.shaNo) : null, b.bankName, b.bankBranch, b.bankAccount ? encrypt(b.bankAccount) : null, last(b.bankAccount, 4), b.healthNotes ? encrypt(b.healthNotes) : null])).rows[0]
      await event(c, u, e.id, 'hire', hire, { salary: b.baseSalary, type: b.employmentType }); await promoteManager(c, b.managerId)
      if (b.employmentType !== 'permanent' || b.contractEnd) await c.query('INSERT INTO contracts(account_id,employee_id,kind,start_date,end_date,created_by) VALUES($1,$2,$3,$4,$5,$6)', [u.account_id, e.id, b.employmentType === 'contract' ? 'fixed_term' : b.employmentType === 'intern' ? 'internship' : b.employmentType === 'casual' ? 'casual' : 'permanent', hire, b.contractEnd ?? null, u.id])
      if (b.startOnboarding) await startChecklist(c, u.account_id, e.id, 'onboarding', hire)
      await audit(c, u, 'employee.create', 'employee', e.id, { employee_no: no }); return { id: e.id as string, employee_no: no }
    })
    if (b.startOnboarding) notifyIt(u.account_id, `New starter: ${b.firstName} ${b.lastName}`, `${b.firstName} ${b.lastName} starts on ${hire}. Please prepare equipment and system accounts.`, { employeeId: out.id, kind: 'onboarding' }).catch(() => undefined)
    res.status(201).json(out)
  })
  app.get('/api/employees/:id', read, async (req, res) => {
    const u = me(res), id = uuid.parse(req.params.id); await employeeOf(u, id); const r = await loadEmployee(pool, u.account_id, id)
    const out: any = shape(u, r); if (u.role === 'manager' && u.employee_id !== id) out.reports_to_me = true
    res.json(out)
  })
  app.patch('/api/employees/:id', hr, async (req, res) => {
    const u = me(res), id = uuid.parse(req.params.id), cur = await employeeOf(u, id), b = z.object({ firstName: text(80).min(1).optional(), lastName: text(80).min(1).optional(), otherNames: opt(80), workEmail: z.string().trim().toLowerCase().email().max(200).nullable().optional(), personalEmail: z.string().trim().toLowerCase().email().max(200).nullable().optional(), phone: opt(30), dob: dateStr.nullable().optional(), gender: z.enum(['female', 'male', 'other']).nullable().optional(),
      maritalStatus: opt(30), nationality: opt(60), address: opt(300), emergencyName: opt(120), emergencyPhone: opt(30), emergencyRelation: opt(60), departmentId: uuid.nullable().optional(), positionId: uuid.nullable().optional(), locationId: uuid.nullable().optional(), managerId: uuid.nullable().optional(), shiftId: uuid.nullable().optional(), employmentType: z.enum(['permanent', 'contract', 'casual', 'intern']).optional() }).merge(ident).partial().parse(req.body)
    if (cur.status === 'exited') throw new HttpError(400, 'This employee has left. Their record can no longer be changed.')
    await tx(async c => {
      await ref(c, u.account_id, b, id)
      const set = (k: string) => k in b
      await c.query(`UPDATE employees SET first_name=COALESCE($2,first_name),last_name=COALESCE($3,last_name),other_names=CASE WHEN $4 THEN $5 ELSE other_names END,work_email=CASE WHEN $6 THEN $7 ELSE work_email END,personal_email=CASE WHEN $8 THEN $9 ELSE personal_email END,phone=CASE WHEN $10 THEN $11 ELSE phone END,dob=CASE WHEN $12 THEN $13 ELSE dob END,gender=CASE WHEN $14 THEN $15 ELSE gender END,
        marital_status=CASE WHEN $16 THEN $17 ELSE marital_status END,nationality=CASE WHEN $18 THEN $19 ELSE nationality END,address=CASE WHEN $20 THEN $21 ELSE address END,emergency_name=CASE WHEN $22 THEN $23 ELSE emergency_name END,emergency_phone=CASE WHEN $24 THEN $25 ELSE emergency_phone END,emergency_relation=CASE WHEN $26 THEN $27 ELSE emergency_relation END,
        department_id=CASE WHEN $28 THEN $29 ELSE department_id END,position_id=CASE WHEN $30 THEN $31 ELSE position_id END,location_id=CASE WHEN $32 THEN $33 ELSE location_id END,manager_id=CASE WHEN $34 THEN $35 ELSE manager_id END,shift_id=CASE WHEN $36 THEN $37 ELSE shift_id END,employment_type=COALESCE($38,employment_type) WHERE id=$1`,
        [id, b.firstName ?? null, b.lastName ?? null, set('otherNames'), b.otherNames ?? null, set('workEmail'), b.workEmail ?? null, set('personalEmail'), b.personalEmail ?? null, set('phone'), b.phone ?? null, set('dob'), b.dob ?? null, set('gender'), b.gender ?? null, set('maritalStatus'), b.maritalStatus ?? null, set('nationality'), b.nationality ?? null, set('address'), b.address ?? null,
          set('emergencyName'), b.emergencyName ?? null, set('emergencyPhone'), b.emergencyPhone ?? null, set('emergencyRelation'), b.emergencyRelation ?? null, set('departmentId'), b.departmentId ?? null, set('positionId'), b.positionId ?? null, set('locationId'), b.locationId ?? null, set('managerId'), b.managerId ?? null, set('shiftId'), b.shiftId ?? null, b.employmentType ?? null])
      const today = new Date().toISOString().slice(0, 10)
      if (set('positionId') && (b.positionId ?? null) !== cur.position_id) await event(c, u, id, 'promotion', today, { from: cur.position_id, to: b.positionId ?? null }); if ((set('departmentId') && (b.departmentId ?? null) !== cur.department_id) || (set('locationId') && (b.locationId ?? null) !== cur.location_id)) await event(c, u, id, 'transfer', today, { department: b.departmentId ?? cur.department_id, location: b.locationId ?? cur.location_id })
      if (set('managerId') && (b.managerId ?? null) !== cur.manager_id) { await event(c, u, id, 'manager_change', today, { from: cur.manager_id, to: b.managerId ?? null }); await promoteManager(c, b.managerId) }
      // sensitive fields: replaced only when a new value is typed
      const sens: [string, any][] = [['national_id', b.nationalId], ['kra_pin', b.kraPin], ['nssf_no', b.nssfNo], ['sha_no', b.shaNo], ['bank_account', b.bankAccount], ['health_notes', b.healthNotes]]
      for (const [col, v] of sens) if (v) { await c.query(`UPDATE employees SET ${col}_enc=$2 WHERE id=$1`, [id, encrypt(v)]); if (col === 'national_id') await c.query('UPDATE employees SET national_id_last3=$2 WHERE id=$1', [id, last(v, 3)]); if (col === 'bank_account') await c.query('UPDATE employees SET bank_last4=$2 WHERE id=$1', [id, last(v, 4)]) }
      if (b.bankName) await c.query('UPDATE employees SET bank_name=$2 WHERE id=$1', [id, b.bankName]); if (b.bankBranch) await c.query('UPDATE employees SET bank_branch=$2 WHERE id=$1', [id, b.bankBranch])
      await audit(c, u, 'employee.update', 'employee', id, { fields: Object.keys(b).filter(k => !['nationalId', 'kraPin', 'nssfNo', 'shaNo', 'bankAccount', 'healthNotes'].includes(k)), sensitive_changed: sens.filter(([, v]) => v).map(([k]) => k) })
    })
    res.json({ ok: true })
  })
  // Pay changes are their own action: dated, with a reason, and kept in the history.
  app.post('/api/employees/:id/salary', need('admin', 'hr', 'finance'), async (req, res) => {
    const u = me(res), id = uuid.parse(req.params.id), cur = await employeeOf(u, id), b = z.object({ newSalary: z.number().min(0).max(1e8), effectiveDate: dateStr.optional(), reason: text(200).min(3) }).parse(req.body)
    if (cur.status === 'exited') throw new HttpError(400, 'This employee has left'); if (Number(cur.base_salary) === b.newSalary) throw new HttpError(400, 'That is already the salary')
    const eff = b.effectiveDate ?? new Date().toISOString().slice(0, 10)
    await tx(async c => { await c.query('UPDATE employees SET base_salary=$2 WHERE id=$1', [id, b.newSalary]); await event(c, u, id, 'salary_change', eff, { from: Number(cur.base_salary), to: b.newSalary, reason: b.reason }); await audit(c, u, 'employee.salary', 'employee', id, { from: Number(cur.base_salary), to: b.newSalary }) })
    res.json({ ok: true })
  })
  // Identity numbers and bank accounts are shown only on request, and every request is recorded.
  app.post('/api/employees/:id/reveal', read, async (req, res) => {
    const u = me(res), id = uuid.parse(req.params.id), self = u.employee_id === id; if (!self && !PAY_ROLES.includes(u.role)) throw new HttpError(403, 'You do not have permission to see these details')
    const b = z.object({ fields: z.array(z.enum(['nationalId', 'kraPin', 'nssfNo', 'shaNo', 'bankAccount', 'healthNotes'])).min(1) }).parse(req.body); const r = await employeeOf(u, id); const out: Record<string, string | null> = {}
    const col: Record<string, string> = { nationalId: 'national_id_enc', kraPin: 'kra_pin_enc', nssfNo: 'nssf_no_enc', shaNo: 'sha_no_enc', bankAccount: 'bank_account_enc', healthNotes: 'health_notes_enc' }
    for (const f of b.fields) { if (f === 'healthNotes' && !self && !HR_ROLES.includes(u.role)) throw new HttpError(403, 'Health details are for HR only'); out[f] = r[col[f]] ? decrypt(r[col[f]]) : null }
    await audit(pool, u, 'employee.reveal_sensitive', 'employee', id, { fields: b.fields, self }); res.json(out)
  })
  app.get('/api/employees/:id/events', need('admin', 'hr', 'finance', 'auditor', 'employee', 'manager'), async (req, res) => {
    const u = me(res), id = uuid.parse(req.params.id); await employeeOf(u, id); if (u.role === 'manager' && u.employee_id !== id) throw new HttpError(403, 'You do not have permission to see this history')
    const showPay = PAY_ROLES.includes(u.role) || u.employee_id === id
    res.json((await pool.query('SELECT e.id,e.kind,e.effective_date,e.detail,c.name AS by FROM employment_events e LEFT JOIN users c ON c.id=e.created_by WHERE e.employee_id=$1 ORDER BY e.effective_date DESC,e.created_at DESC', [id])).rows.map(r => (r.kind === 'salary_change' && !showPay ? { ...r, detail: {} } : r)))
  })

  // ---- status, probation, leaving ----
  app.post('/api/employees/:id/status', hr, async (req, res) => {
    const u = me(res), id = uuid.parse(req.params.id), cur = await employeeOf(u, id), b = z.object({ status: z.enum(['active', 'probation', 'suspended']), reason: text(200).min(3) }).parse(req.body)
    if (cur.status === 'exited') throw new HttpError(400, 'This employee has left'); if (cur.status === b.status) throw new HttpError(400, 'That is already the status')
    await tx(async c => { await c.query('UPDATE employees SET status=$2 WHERE id=$1', [id, b.status]); await event(c, u, id, 'status_change', new Date().toISOString().slice(0, 10), { from: cur.status, to: b.status, reason: b.reason }); await audit(c, u, 'employee.status', 'employee', id, b) }); res.json({ ok: true })
  })
  app.post('/api/employees/:id/confirm', hr, async (req, res) => {
    const u = me(res), id = uuid.parse(req.params.id), cur = await employeeOf(u, id); if (cur.status !== 'probation') throw new HttpError(400, 'Only someone on probation can be confirmed')
    await tx(async c => { await c.query("UPDATE employees SET status='active' WHERE id=$1", [id]); await event(c, u, id, 'status_change', new Date().toISOString().slice(0, 10), { from: 'probation', to: 'active', reason: 'Confirmed after probation' }); await audit(c, u, 'employee.confirm', 'employee', id) }); res.json({ ok: true })
  })
  app.post('/api/employees/:id/exit', hr, async (req, res) => {
    const u = me(res), id = uuid.parse(req.params.id), cur = await employeeOf(u, id), b = z.object({ exitDate: dateStr, reason: text(200).min(3), noticeGivenOn: dateStr.optional() }).parse(req.body)
    if (cur.status === 'exited') throw new HttpError(400, 'This employee has already left'); if (b.exitDate < iso(cur.hire_date)!) throw new HttpError(400, 'The last day cannot be before the start date')
    const today = new Date().toISOString().slice(0, 10), left = b.exitDate <= today
    await tx(async c => {
      await c.query("UPDATE employees SET exit_date=$2,exit_reason=$3,notice_given_on=$4,status='on_notice' WHERE id=$1", [id, b.exitDate, b.reason, b.noticeGivenOn ?? today])
      await event(c, u, id, 'exit', b.exitDate, { reason: b.reason }); await startChecklist(c, u.account_id, id, 'offboarding', b.exitDate); if (left) await finishExit(c, u.account_id, id); await audit(c, u, 'employee.exit', 'employee', id, { exitDate: b.exitDate })
    })
    notifyIt(u.account_id, `Leaver: ${cur.first_name} ${cur.last_name}`, `${cur.first_name} ${cur.last_name}'s last day is ${b.exitDate}. Please collect equipment and remove access.`, { employeeId: id, kind: 'offboarding' }).catch(() => undefined)
    res.json({ ok: true, left })
  })
  app.post('/api/employees/:id/rehire', hr, async (req, res) => {
    const u = me(res), id = uuid.parse(req.params.id), cur = await employeeOf(u, id), b = z.object({ hireDate: dateStr.optional(), baseSalary: z.number().min(0).max(1e8).optional() }).parse(req.body); if (cur.status !== 'exited') throw new HttpError(400, 'Only someone who has left can be rehired')
    await tx(async c => { await assertEmployeeSlot(u.account_id, c); const hire = b.hireDate ?? new Date().toISOString().slice(0, 10); await c.query("UPDATE employees SET status='active',hire_date=$2,exit_date=NULL,exit_reason=NULL,notice_given_on=NULL,base_salary=COALESCE($3,base_salary) WHERE id=$1", [id, hire, b.baseSalary ?? null]); await event(c, u, id, 'rehire', hire, {}); await c.query('UPDATE users SET active=true WHERE employee_id=$1', [id]); await audit(c, u, 'employee.rehire', 'employee', id) }); res.json({ ok: true })
  })

  // ---- contracts ----
  app.get('/api/employees/:id/contracts', need('admin', 'hr', 'employee', 'auditor'), async (req, res) => { const u = me(res), id = uuid.parse(req.params.id); await employeeOf(u, id); res.json((await pool.query('SELECT id,kind,start_date,end_date,notes FROM contracts WHERE employee_id=$1 ORDER BY start_date DESC', [id])).rows) })
  app.post('/api/employees/:id/contracts', hr, async (req, res) => {
    const u = me(res), id = uuid.parse(req.params.id); await employeeOf(u, id); const b = z.object({ kind: z.enum(['permanent', 'fixed_term', 'probation', 'casual', 'internship']), startDate: dateStr, endDate: dateStr.nullable().optional(), notes: opt(300) }).parse(req.body)
    if (b.endDate && b.endDate < b.startDate) throw new HttpError(400, 'The end date is before the start date'); if (b.kind === 'fixed_term' && !b.endDate) throw new HttpError(400, 'A fixed-term contract needs an end date')
    const r = (await pool.query('INSERT INTO contracts(account_id,employee_id,kind,start_date,end_date,notes,created_by) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id', [u.account_id, id, b.kind, b.startDate, b.endDate ?? null, b.notes, u.id])).rows[0]; await audit(pool, u, 'contract.create', 'employee', id, b); res.status(201).json(r)
  })
  app.delete('/api/contracts/:id', hr, async (req, res) => { const u = me(res), r = await pool.query('DELETE FROM contracts WHERE id=$1 AND account_id=$2 RETURNING employee_id', [uuid.parse(req.params.id), u.account_id]); if (!r.rowCount) throw new HttpError(404, 'Contract not found'); await audit(pool, u, 'contract.delete', 'employee', r.rows[0].employee_id); res.json({ ok: true }) })

  // ---- equipment issued ----
  app.get('/api/employees/:id/assets', need('admin', 'hr', 'employee', 'manager'), async (req, res) => { const u = me(res), id = uuid.parse(req.params.id); await employeeOf(u, id); res.json((await pool.query('SELECT id,description,tag,issued_on,returned_on,condition FROM employee_assets WHERE employee_id=$1 ORDER BY issued_on DESC', [id])).rows) })
  app.post('/api/employees/:id/assets', need('admin', 'hr'), async (req, res) => {
    const u = me(res), id = uuid.parse(req.params.id); await employeeOf(u, id); const b = z.object({ description: text(120).min(2), tag: opt(40), issuedOn: dateStr.optional() }).parse(req.body)
    const r = (await pool.query('INSERT INTO employee_assets(account_id,employee_id,description,tag,issued_on,created_by) VALUES($1,$2,$3,$4,COALESCE($5::date,current_date),$6) RETURNING id', [u.account_id, id, b.description, b.tag, b.issuedOn ?? null, u.id])).rows[0]; await audit(pool, u, 'asset.issue', 'employee', id, { description: b.description }); res.status(201).json(r)
  })
  app.post('/api/assets/:id/return', need('admin', 'hr'), async (req, res) => {
    const u = me(res), b = z.object({ condition: opt(120) }).parse(req.body), r = await pool.query('UPDATE employee_assets SET returned_on=current_date,condition=$3 WHERE id=$1 AND account_id=$2 AND returned_on IS NULL RETURNING employee_id', [uuid.parse(req.params.id), u.account_id, b.condition]); if (!r.rowCount) throw new HttpError(404, 'Not found or already returned')
    await audit(pool, u, 'asset.return', 'employee', r.rows[0].employee_id); res.json({ ok: true })
  })

  // ---- disciplinary records: HR and the administrator only; the employee sees their own ----
  app.get('/api/employees/:id/discipline', need('admin', 'hr', 'employee', 'manager'), async (req, res) => {
    const u = me(res), id = uuid.parse(req.params.id); await employeeOf(u, id); if (!HR_ROLES.includes(u.role) && u.employee_id !== id) throw new HttpError(403, 'You do not have permission to see these records')
    res.json((await pool.query('SELECT d.id,d.kind,d.on_date,d.description,d.outcome,d.acknowledged_at,x.name AS issued_by FROM discipline d LEFT JOIN users x ON x.id=d.issued_by WHERE d.employee_id=$1 ORDER BY d.on_date DESC', [id])).rows)
  })
  app.post('/api/employees/:id/discipline', hr, async (req, res) => {
    const u = me(res), id = uuid.parse(req.params.id); await employeeOf(u, id); const b = z.object({ kind: z.enum(['verbal', 'written', 'final', 'suspension', 'other']), onDate: dateStr.optional(), description: text(2000).min(5), outcome: opt(500) }).parse(req.body)
    const r = (await pool.query('INSERT INTO discipline(account_id,employee_id,kind,on_date,description,outcome,issued_by) VALUES($1,$2,$3,COALESCE($4::date,current_date),$5,$6,$7) RETURNING id', [u.account_id, id, b.kind, b.onDate ?? null, b.description, b.outcome, u.id])).rows[0]
    await audit(pool, u, 'discipline.create', 'employee', id, { kind: b.kind }); const us = (await pool.query('SELECT id FROM users WHERE employee_id=$1 AND active', [id])).rows.map(x => x.id as string); if (us.length) await pushNotification(pool, us, 'A formal note was added to your record', 'Open My record to read and acknowledge it.', '#/me'); res.status(201).json(r)
  })
  app.post('/api/discipline/:id/acknowledge', read, async (req, res) => { const u = me(res); const r = await pool.query('UPDATE discipline SET acknowledged_at=now() WHERE id=$1 AND account_id=$2 AND employee_id=$3 AND acknowledged_at IS NULL RETURNING id', [uuid.parse(req.params.id), u.account_id, u.employee_id]); if (!r.rowCount) throw new HttpError(404, 'Record not found'); await audit(pool, u, 'discipline.acknowledge', 'employee', u.employee_id!); res.json({ ok: true }) })
}
