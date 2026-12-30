import type { Express, Response } from 'express'
import { z } from 'zod'
import { pool, tx } from './db.js'
import { HttpError, me, need, audit, pushNotification, HR_ROLES } from './core.js'
import { encrypt, decrypt } from './secrets.js'
import { loadEmployee, shape } from './employees.js'
import { startPdf, letterPdf } from './pdf.js'

const uuid = z.string().uuid()
const text = (n: number) => z.string().trim().max(n)
const iso = (d: any) => String(d instanceof Date ? d.toISOString() : d).slice(0, 10)
const last = (s: string | null | undefined, n: number) => (s ? s.replace(/\s/g, '').slice(-n) : null)
const kes = (n: number) => 'KSh ' + Number(n).toLocaleString('en-KE')

/** The employee's own side: profile, changes that need HR to check them, letters, and company policies. */
export function registerSelfService(app: Express) {
  const any = need('admin', 'hr', 'payroll', 'finance', 'manager', 'employee', 'auditor'), hr = need('admin', 'hr'), linked = need('admin', 'hr', 'payroll', 'finance', 'manager', 'employee')
  app.get('/api/me/profile', linked, async (_q, res) => { const u = me(res); if (!u.employee_id) throw new HttpError(404, 'Your login is not linked to an employee record'); res.json(shape(u, await loadEmployee(pool, u.account_id, u.employee_id))) })
  // Contact details change straight away. Bank, identity and pay-related details are sent to HR to check first (this stops someone with your password redirecting your salary).
  app.patch('/api/me/profile', linked, async (req, res) => {
    const u = me(res); if (!u.employee_id) throw new HttpError(404, 'Your login is not linked to an employee record')
    const b = z.object({ phone: text(30), address: text(300), personalEmail: z.string().trim().toLowerCase().email().max(200), emergencyName: text(120), emergencyPhone: text(30), emergencyRelation: text(60) }).partial().parse(req.body), col: Record<string, string> = { phone: 'phone', address: 'address', personalEmail: 'personal_email', emergencyName: 'emergency_name', emergencyPhone: 'emergency_phone', emergencyRelation: 'emergency_relation' }
    for (const [k, v] of Object.entries(b)) await pool.query(`UPDATE employees SET ${col[k]}=$2 WHERE id=$1`, [u.employee_id, v || null]); await audit(pool, u, 'profile.update', 'employee', u.employee_id, { fields: Object.keys(b) }); res.json({ ok: true })
  })
  app.post('/api/me/change-requests', linked, async (req, res) => {
    const u = me(res); if (!u.employee_id) throw new HttpError(404, 'Your login is not linked to an employee record')
    const b = z.object({ bankName: text(80), bankBranch: text(80), bankAccount: text(40), nationalId: text(30), kraPin: text(20), nssfNo: text(30), shaNo: text(30) }).partial().parse(req.body); const keys = Object.keys(b) as (keyof typeof b)[]; if (!keys.length) throw new HttpError(400, 'Enter at least one change')
    if ((await pool.query("SELECT 1 FROM change_requests WHERE employee_id=$1 AND status='pending'", [u.employee_id])).rowCount) throw new HttpError(409, 'You already have a change waiting for HR')
    const stored: Record<string, string> = {}; for (const k of keys) stored[k] = encrypt(String(b[k]))
    const r = (await pool.query('INSERT INTO change_requests(account_id,employee_id,changes) VALUES($1,$2,$3) RETURNING id', [u.account_id, u.employee_id, JSON.stringify(stored)])).rows[0]
    const who = (await pool.query("SELECT id FROM users WHERE account_id=$1 AND active AND role IN ('hr','admin') AND (employee_id IS NULL OR employee_id<>$2)", [u.account_id, u.employee_id])).rows.map(x => x.id as string); await pushNotification(pool, who, 'A personal details change needs checking', keys.join(', ').replace(/([A-Z])/g, ' $1').toLowerCase(), '#/requests'); await audit(pool, u, 'change.request', 'employee', u.employee_id, { fields: keys }); res.status(201).json(r)
  })
  app.get('/api/change-requests', linked, async (_q, res) => {
    const u = me(res), rows = (await pool.query(`SELECT c.id,c.employee_id,e.first_name||' '||e.last_name AS employee,c.changes,c.status,c.note,c.created_at FROM change_requests c JOIN employees e ON e.id=c.employee_id WHERE c.account_id=$1 AND ($2::boolean OR c.employee_id=$3) ORDER BY (c.status='pending') DESC,c.created_at DESC LIMIT 100`, [u.account_id, HR_ROLES.includes(u.role), u.employee_id])).rows
    res.json(rows.map(r => ({ ...r, changes: Object.fromEntries(Object.entries(r.changes as Record<string, string>).map(([k, v]) => { const plain = decrypt(v); return [k, k === 'bankName' || k === 'bankBranch' ? plain : '…' + plain.replace(/\s/g, '').slice(-3)] })) })))
  })
  app.post('/api/change-requests/:id/decide', hr, async (req, res) => {
    const u = me(res), b = z.object({ approve: z.boolean(), note: text(200).optional() }).parse(req.body)
    await tx(async c => {
      const r = (await c.query("SELECT * FROM change_requests WHERE id=$1 AND account_id=$2 AND status='pending' FOR UPDATE", [uuid.parse(req.params.id), u.account_id])).rows[0]; if (!r) throw new HttpError(404, 'No such pending request'); if (r.employee_id === u.employee_id) throw new HttpError(403, 'Someone else must check changes to your own details')
      if (!b.approve && !b.note) throw new HttpError(400, 'Say why, so the employee can fix it')
      if (b.approve) { const ch = r.changes as Record<string, string>; const d = (k: string) => (ch[k] ? decrypt(ch[k]) : null)
        if (ch.bankName) await c.query('UPDATE employees SET bank_name=$2 WHERE id=$1', [r.employee_id, d('bankName')]); if (ch.bankBranch) await c.query('UPDATE employees SET bank_branch=$2 WHERE id=$1', [r.employee_id, d('bankBranch')])
        if (ch.bankAccount) await c.query('UPDATE employees SET bank_account_enc=$2,bank_last4=$3 WHERE id=$1', [r.employee_id, ch.bankAccount, last(d('bankAccount'), 4)]); if (ch.nationalId) await c.query('UPDATE employees SET national_id_enc=$2,national_id_last3=$3 WHERE id=$1', [r.employee_id, ch.nationalId, last(d('nationalId'), 3)])
        if (ch.kraPin) await c.query('UPDATE employees SET kra_pin_enc=$2 WHERE id=$1', [r.employee_id, ch.kraPin]); if (ch.nssfNo) await c.query('UPDATE employees SET nssf_no_enc=$2 WHERE id=$1', [r.employee_id, ch.nssfNo]); if (ch.shaNo) await c.query('UPDATE employees SET sha_no_enc=$2 WHERE id=$1', [r.employee_id, ch.shaNo]) }
      await c.query('UPDATE change_requests SET status=$2,decided_by=$3,decided_at=now(),note=$4 WHERE id=$1', [r.id, b.approve ? 'approved' : 'rejected', u.id, b.note ?? null]); await audit(c, u, b.approve ? 'change.approve' : 'change.reject', 'employee', r.employee_id, { fields: Object.keys(r.changes) })
      const us = (await c.query('SELECT id FROM users WHERE employee_id=$1 AND active', [r.employee_id])).rows.map(x => x.id as string); await pushNotification(c, us, `Your details change was ${b.approve ? 'approved' : 'declined'}`, b.note ?? null, '#/me')
    }); res.json({ ok: true })
  })

  // ---- letters ----
  app.post('/api/me/letters', linked, async (req, res) => {
    const u = me(res); if (!u.employee_id) throw new HttpError(404, 'Your login is not linked to an employee record'); const b = z.object({ kind: z.enum(['employment', 'salary', 'reference']), purpose: text(200).optional() }).parse(req.body)
    const r = (await pool.query('INSERT INTO letter_requests(account_id,employee_id,kind,purpose) VALUES($1,$2,$3,$4) RETURNING id', [u.account_id, u.employee_id, b.kind, b.purpose ?? null])).rows[0]
    const who = (await pool.query("SELECT id FROM users WHERE account_id=$1 AND active AND role IN ('hr','admin') AND (employee_id IS NULL OR employee_id<>$2)", [u.account_id, u.employee_id])).rows.map(x => x.id as string); await pushNotification(pool, who, 'A letter was requested', b.kind, '#/requests'); res.status(201).json(r)
  })
  app.get('/api/letters', linked, async (_q, res) => {
    const u = me(res); res.json((await pool.query(`SELECT l.id,l.employee_id,e.first_name||' '||e.last_name AS employee,l.kind,l.purpose,l.status,l.created_at,l.issued_at FROM letter_requests l JOIN employees e ON e.id=l.employee_id WHERE l.account_id=$1 AND ($2::boolean OR l.employee_id=$3) ORDER BY (l.status='pending') DESC,l.created_at DESC LIMIT 100`, [u.account_id, HR_ROLES.includes(u.role), u.employee_id])).rows)
  })
  app.post('/api/letters/:id/decide', hr, async (req, res) => {
    const u = me(res), b = z.object({ issue: z.boolean() }).parse(req.body), r = (await pool.query("SELECT * FROM letter_requests WHERE id=$1 AND account_id=$2 AND status='pending'", [uuid.parse(req.params.id), u.account_id])).rows[0]; if (!r) throw new HttpError(404, 'No such pending request'); if (r.employee_id === u.employee_id) throw new HttpError(403, 'Someone else must issue letters about you')
    await pool.query('UPDATE letter_requests SET status=$2,issued_by=$3,issued_at=now() WHERE id=$1', [r.id, b.issue ? 'issued' : 'declined', u.id]); await audit(pool, u, b.issue ? 'letter.issue' : 'letter.decline', 'employee', r.employee_id, { kind: r.kind })
    const us = (await pool.query('SELECT id FROM users WHERE employee_id=$1 AND active', [r.employee_id])).rows.map(x => x.id as string); await pushNotification(pool, us, b.issue ? 'Your letter is ready' : 'Your letter request was declined', b.issue ? 'Download it from Requests.' : 'Please speak to HR.', '#/requests'); res.json({ ok: true })
  })
  app.get('/api/letters/:id/pdf', linked, async (req, res) => {
    const u = me(res), l = (await pool.query("SELECT * FROM letter_requests WHERE id=$1 AND account_id=$2 AND status='issued'", [uuid.parse(req.params.id), u.account_id])).rows[0]; if (!l || (l.employee_id !== u.employee_id && !HR_ROLES.includes(u.role))) throw new HttpError(404, 'Letter not found')
    const e = await loadEmployee(pool, u.account_id, l.employee_id), co = (await pool.query('SELECT coalesce(s.legal_name,a.name) AS name,s.address,s.phone FROM accounts a LEFT JOIN account_settings s ON s.account_id=a.id WHERE a.id=$1', [u.account_id])).rows[0], by = (await pool.query('SELECT name FROM users WHERE id=$1', [l.issued_by])).rows[0]?.name ?? 'Human Resources'
    const name = `${e.first_name} ${e.last_name}`, pos = e.position ? ` as ${e.position}` : '', since = iso(e.hire_date), still = e.status !== 'exited', type = ({ permanent: 'a permanent', contract: 'a fixed-term contract', casual: 'a casual', intern: 'an internship' } as Record<string, string>)[e.employment_type]
    const employment = `This is to confirm that ${name} (employee number ${e.employee_no}) ${still ? 'is employed' : 'was employed'} by ${co.name}${pos}${e.department ? ` in the ${e.department} department` : ''} since ${since}${still ? '' : ` until ${iso(e.exit_date)}`}, on ${type} basis.`
    const paragraphs = l.kind === 'employment' ? [employment, 'This letter is issued at the employee\'s request' + (l.purpose ? ` for: ${l.purpose}.` : '.')]
      : l.kind === 'salary' ? [employment, `${name} earns a basic salary of ${kes(Number(e.base_salary))} per month, before statutory deductions.`, 'This letter is issued at the employee\'s request' + (l.purpose ? ` for: ${l.purpose}.` : '.') + ' It is not a guarantee of future employment or pay.']
      : [employment, `During this time ${name} ${still ? 'has worked' : 'worked'} with us. For any further details about conduct and performance, please contact Human Resources.`, 'This reference is issued at the employee\'s request' + (l.purpose ? ` for: ${l.purpose}.` : '.')]
    await audit(pool, u, 'letter.download', 'employee', l.employee_id, { kind: l.kind }); startPdf(res as Response, `${l.kind}-letter-${e.employee_no}.pdf`, doc => letterPdf(doc, co, { date: new Date().toISOString().slice(0, 10), ref: `${e.employee_no}/${l.kind.toUpperCase().slice(0, 3)}/${iso(l.issued_at)}`, title: l.kind === 'employment' ? 'Confirmation of employment' : l.kind === 'salary' ? 'Salary and employment confirmation' : 'Letter of reference', paragraphs, signer: by }))
  })

  // ---- company policies ----
  app.get('/api/policies', any, async (_q, res) => {
    const u = me(res); res.json((await pool.query(`SELECT p.id,p.title,p.version,p.body,p.effective_from,p.active,EXISTS (SELECT 1 FROM policy_acks a WHERE a.policy_id=p.id AND a.employee_id=$2) AS acknowledged,(SELECT count(*)::int FROM policy_acks a WHERE a.policy_id=p.id) AS acks FROM policies p WHERE p.account_id=$1 AND ($3::boolean OR p.active) ORDER BY p.active DESC,p.created_at DESC`, [u.account_id, u.employee_id, HR_ROLES.includes(u.role)])).rows.map(r => ({ ...r, acks: HR_ROLES.includes(u.role) ? r.acks : undefined })))
  })
  app.post('/api/policies', hr, async (req, res) => {
    const u = me(res), b = z.object({ title: text(120).min(3), body: text(20000).min(10), effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).parse(req.body)
    const prev = (await pool.query('SELECT max(version) AS v FROM policies WHERE account_id=$1 AND lower(title)=lower($2)', [u.account_id, b.title])).rows[0].v ?? 0
    const r = await tx(async c => { await c.query('UPDATE policies SET active=false WHERE account_id=$1 AND lower(title)=lower($2)', [u.account_id, b.title]); return (await c.query('INSERT INTO policies(account_id,title,version,body,effective_from,created_by) VALUES($1,$2,$3,$4,COALESCE($5::date,current_date),$6) RETURNING id', [u.account_id, b.title, prev + 1, b.body, b.effectiveFrom ?? null, u.id])).rows[0] })
    const us = (await pool.query("SELECT u.id FROM users u WHERE u.account_id=$1 AND u.active AND u.employee_id IS NOT NULL", [u.account_id])).rows.map(x => x.id as string); await pushNotification(pool, us, `Policy ${prev ? 'updated' : 'published'}: ${b.title}`, 'Please read and acknowledge it in Policies.', '#/policies'); await audit(pool, u, 'policy.publish', 'policy', r.id, { title: b.title, version: prev + 1 }); res.status(201).json({ id: r.id, version: prev + 1 })
  })
  app.post('/api/policies/:id/acknowledge', linked, async (req, res) => {
    const u = me(res); if (!u.employee_id) throw new HttpError(400, 'Your login is not linked to an employee record'); const p = (await pool.query('SELECT id FROM policies WHERE id=$1 AND account_id=$2 AND active', [uuid.parse(req.params.id), u.account_id])).rows[0]; if (!p) throw new HttpError(404, 'Policy not found')
    await pool.query('INSERT INTO policy_acks(policy_id,employee_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [p.id, u.employee_id]); await audit(pool, u, 'policy.ack', 'policy', p.id); res.json({ ok: true })
  })
  app.get('/api/policies/:id/pending', hr, async (req, res) => { const u = me(res); res.json((await pool.query("SELECT e.id,e.employee_no,e.first_name||' '||e.last_name AS name FROM employees e WHERE e.account_id=$1 AND e.status<>'exited' AND NOT EXISTS (SELECT 1 FROM policy_acks a WHERE a.policy_id=$2 AND a.employee_id=e.id) ORDER BY e.first_name", [u.account_id, uuid.parse(req.params.id)])).rows) })
}
