import type { Express } from 'express'
import { z } from 'zod'
import { pool, tx } from './db.js'
import { HttpError, me, need, audit, employeeOf, pushNotification } from './core.js'
import { storageStatus } from './storage.js'
import { emailStatus } from './mail.js'
import { decrypt } from './secrets.js'
import { deliverPush } from './push.js'
import type { Deps } from './deps.js'

const uuid = z.string().uuid()
const text = (n: number) => z.string().trim().max(n)
const iso = (d: any) => (d ? String(d instanceof Date ? d.toISOString() : d).slice(0, 10) : null)
const validZone = (z_: string) => { try { new Intl.DateTimeFormat('en', { timeZone: z_ }); return true } catch { return false } }

export function registerSettings(app: Express, d: Deps) {
  const admin = need('admin'), hr = need('admin', 'hr'), anyone = need('admin', 'hr', 'payroll', 'finance', 'manager', 'employee', 'auditor'), linked = need('admin', 'hr', 'payroll', 'finance', 'manager', 'employee')
  app.get('/api/settings', hr, async (_q, res) => { const u = me(res), s = (await pool.query('SELECT * FROM account_settings WHERE account_id=$1', [u.account_id])).rows[0]; res.json({ ...s, storage: storageStatus(d.storage), email: emailStatus(), push_configured: d.push.configured() }) })
  app.patch('/api/settings', admin, async (req, res) => {
    const u = me(res), b = z.object({ legalName: text(160), address: text(300), phone: text(40), email: z.string().trim().email().max(200).or(z.literal('')), kraPin: text(20), privacyNotice: text(6000), employeePrefix: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{1,8}$/, 'Use 1 to 8 letters or digits'), employeePad: z.number().int().min(1).max(8),
      workDays: z.array(z.number().int().min(1).max(7)).min(1).max(7), leaveYearStartMonth: z.number().int().min(1).max(12), overtimeWeekday: z.number().min(1).max(5), overtimeRestday: z.number().min(1).max(5), overtimeDivisor: z.number().min(100).max(300), retentionYears: z.number().int().min(1).max(30),
      itEmail: z.string().trim().email().max(200).or(z.literal('')), selfClock: z.boolean(), payslipNotify: z.boolean(), timezone: text(60) }).partial().parse(req.body)
    if (b.timezone && !validZone(b.timezone)) throw new HttpError(400, 'That time zone is not recognised (for example Africa/Nairobi)')
    const cols: Record<string, string> = { legalName: 'legal_name', address: 'address', phone: 'phone', email: 'email', kraPin: 'kra_pin', privacyNotice: 'privacy_notice', employeePrefix: 'employee_prefix', employeePad: 'employee_pad', workDays: 'work_days', leaveYearStartMonth: 'leave_year_start_month', overtimeWeekday: 'overtime_weekday', overtimeRestday: 'overtime_restday', overtimeDivisor: 'overtime_divisor', retentionYears: 'retention_years', itEmail: 'it_email', selfClock: 'self_clock', payslipNotify: 'payslip_notify', timezone: 'timezone' }
    for (const [k, v] of Object.entries(b)) await pool.query(`UPDATE account_settings SET ${cols[k]}=$2 WHERE account_id=$1`, [u.account_id, Array.isArray(v) ? [...new Set(v)].sort() : v === '' ? null : v]); await audit(pool, u, 'settings.update', 'account', u.account_id, { fields: Object.keys(b) }); res.json({ ok: true })
  })
  app.post('/api/settings/storage/test', admin, async (_q, res) => {
    const u = me(res), key = `${u.account_id}/storage-test-${Date.now()}`, body = Buffer.from('PeopleOS storage test ' + new Date().toISOString()), t0 = Date.now()
    try { await d.storage.put(key, body, 'text/plain'); const back = await d.storage.get(key); if (!back.equals(body)) throw new Error('The file that came back was not the same as the one saved'); await d.storage.del(key) } catch (e) { await d.storage.del(key).catch(() => undefined); throw new HttpError(502, `File storage test failed: ${(e as Error).message}`) }
    res.json({ ok: true, ...storageStatus(d.storage), ms: Date.now() - t0 })
  })
  // ---- notifications on the phone (Web Push) ----
  app.get('/api/push/key', anyone, async (_q, res) => { res.json({ publicKey: d.push.publicKey() }) })
  app.get('/api/push/status', anyone, async (_q, res) => { res.json({ configured: d.push.configured(), devices: (await pool.query('SELECT count(*)::int AS n FROM push_subscriptions WHERE user_id=$1', [me(res).id])).rows[0].n }) })
  app.post('/api/push/subscribe', anyone, async (req, res) => {
    const u = me(res), b = z.object({ endpoint: z.string().url().max(1000), keys: z.object({ p256dh: z.string().min(10).max(200), auth: z.string().min(5).max(100) }) }).parse(req.body); if (!d.push.configured()) throw new HttpError(400, 'Phone notifications are not set up on this server yet')
    await pool.query('INSERT INTO push_subscriptions(user_id,endpoint,p256dh,auth) VALUES($1,$2,$3,$4) ON CONFLICT (endpoint) DO UPDATE SET user_id=$1,p256dh=$3,auth=$4', [u.id, b.endpoint, b.keys.p256dh, b.keys.auth]); res.status(201).json({ ok: true })
  })
  app.post('/api/push/unsubscribe', anyone, async (req, res) => { const u = me(res), b = z.object({ endpoint: z.string().max(1000) }).parse(req.body); await pool.query('DELETE FROM push_subscriptions WHERE endpoint=$1 AND user_id=$2', [b.endpoint, u.id]); res.json({ ok: true }) })
  app.post('/api/push/test', anyone, async (_q, res) => {
    const u = me(res); if (!d.push.configured()) throw new HttpError(400, 'Phone notifications are not set up on this server yet'); const n = (await pool.query('SELECT count(*)::int AS n FROM push_subscriptions WHERE user_id=$1', [u.id])).rows[0].n; if (!n) throw new HttpError(400, 'Turn notifications on for this device first')
    await deliverPush([u.id], 'PeopleOS test', 'If you can see this, notifications work on this device.', null); res.json({ ok: true, devices: n })
  })

  // ---- Data Protection Act, 2019: employees' rights over their own information ----
  app.post('/api/me/dsr', linked, async (req, res) => {
    const u = me(res); if (!u.employee_id) throw new HttpError(400, 'Your login is not linked to an employee record'); const b = z.object({ kind: z.enum(['access', 'correction', 'erasure']), detail: text(1000).optional() }).parse(req.body)
    const r = (await pool.query('INSERT INTO dsr_requests(account_id,employee_id,kind,detail) VALUES($1,$2,$3,$4) RETURNING id', [u.account_id, u.employee_id, b.kind, b.detail ?? null])).rows[0]
    const who = (await pool.query("SELECT id FROM users WHERE account_id=$1 AND active AND role IN ('hr','admin') AND (employee_id IS NULL OR employee_id<>$2)", [u.account_id, u.employee_id])).rows.map(x => x.id as string); await pushNotification(pool, who, 'A privacy request was made', b.kind, '#/privacy'); await audit(pool, u, 'dsr.request', 'employee', u.employee_id, { kind: b.kind }); res.status(201).json(r)
  })
  app.get('/api/me/dsr', linked, async (_q, res) => { const u = me(res); res.json((await pool.query('SELECT id,kind,status,response,created_at,handled_at FROM dsr_requests WHERE employee_id=$1 ORDER BY created_at DESC', [u.employee_id])).rows) })
  app.get('/api/dsr', hr, async (_q, res) => { res.json((await pool.query("SELECT r.id,r.kind,r.detail,r.status,r.response,r.created_at,r.handled_at,r.employee_id,e.first_name||' '||e.last_name AS employee FROM dsr_requests r JOIN employees e ON e.id=r.employee_id WHERE r.account_id=$1 ORDER BY (r.status='open') DESC,r.created_at DESC LIMIT 200", [me(res).account_id])).rows) })
  app.patch('/api/dsr/:id', hr, async (req, res) => {
    const u = me(res), b = z.object({ status: z.enum(['done', 'declined']), response: text(1000).min(3) }).parse(req.body), r = (await pool.query("SELECT employee_id FROM dsr_requests WHERE id=$1 AND account_id=$2 AND status='open'", [uuid.parse(req.params.id), u.account_id])).rows[0]; if (!r) throw new HttpError(404, 'Request not found or already handled'); if (r.employee_id === u.employee_id) throw new HttpError(403, 'Someone else must handle a request about your own data')
    await pool.query('UPDATE dsr_requests SET status=$2,response=$3,handled_by=$4,handled_at=now() WHERE id=$1', [uuid.parse(req.params.id), b.status, b.response, u.id]); await audit(pool, u, 'dsr.handle', 'dsr', String(req.params.id), { status: b.status }); res.json({ ok: true })
  })
  /** Everything held about one person. The person themself also gets their identity and bank numbers in full. */
  async function exportOf(accountId: string, id: string, full: boolean) {
    const e = (await pool.query('SELECT * FROM employees WHERE id=$1 AND account_id=$2', [id, accountId])).rows[0], q = async (sql: string) => (await pool.query(sql, [id])).rows
    const dec = (v: string | null) => (v ? (full ? decrypt(v) : '(on file)') : null)
    return { profile: { employee_no: e.employee_no, name: `${e.first_name} ${e.last_name}`, dob: iso(e.dob), gender: e.gender, phone: e.phone, work_email: e.work_email, personal_email: e.personal_email, address: e.address, hire_date: iso(e.hire_date), status: e.status, employment_type: e.employment_type, base_salary: Number(e.base_salary), national_id: dec(e.national_id_enc), kra_pin: dec(e.kra_pin_enc), nssf_no: dec(e.nssf_no_enc), sha_no: dec(e.sha_no_enc), bank: e.bank_name, bank_account: dec(e.bank_account_enc) },
      history: await q('SELECT kind,effective_date,detail FROM employment_events WHERE employee_id=$1 ORDER BY effective_date'), contracts: await q('SELECT kind,start_date,end_date FROM contracts WHERE employee_id=$1'), leave: await q('SELECT l.start_date,l.end_date,l.days,l.status,t.name AS type FROM leave_requests l JOIN leave_types t ON t.id=l.leave_type_id WHERE l.employee_id=$1 ORDER BY l.start_date'),
      payslips: await q('SELECT p.year,p.month,l.gross,l.paye,l.net FROM payroll_lines l JOIN payroll_periods p ON p.id=l.period_id WHERE l.employee_id=$1 ORDER BY p.year,p.month'), reviews: await q('SELECT c.name,r.self_rating,r.mgr_rating,r.status FROM reviews r JOIN review_cycles c ON c.id=r.cycle_id WHERE r.employee_id=$1'), discipline: await q('SELECT kind,on_date,description,outcome FROM discipline WHERE employee_id=$1') }
  }
  app.get('/api/me/export', linked, async (_q, res) => { const u = me(res); if (!u.employee_id) throw new HttpError(404, 'Your login is not linked to an employee record'); await audit(pool, u, 'export.self', 'employee', u.employee_id); res.json(await exportOf(u.account_id, u.employee_id, true)) })
  app.get('/api/employees/:id/export', hr, async (req, res) => { const u = me(res), id = uuid.parse(req.params.id); await employeeOf(u, id); await audit(pool, u, 'export.employee', 'employee', id); res.json(await exportOf(u.account_id, id, false)) })
  // Personal details are removed once the legal retention period after leaving has passed. Pay records stay, without the name.
  app.post('/api/employees/:id/erase', admin, async (req, res) => {
    const u = me(res), id = uuid.parse(req.params.id), e = await employeeOf(u, id); z.object({ confirm: z.literal(true) }).parse(req.body)
    if (e.status !== 'exited') throw new HttpError(400, 'This person still works here'); const keep = (await pool.query('SELECT retention_years FROM account_settings WHERE account_id=$1', [u.account_id])).rows[0].retention_years, until = new Date(iso(e.exit_date) + 'T00:00:00Z'); until.setUTCFullYear(until.getUTCFullYear() + keep)
    if (until.getTime() > Date.now()) throw new HttpError(400, `Employment records must be kept for ${keep} years after someone leaves. They can be erased from ${until.toISOString().slice(0, 10)}.`)
    const docs = (await pool.query("SELECT id,storage_key FROM documents WHERE (entity_type='employee' AND entity_id=$1) OR (entity_type IN ('contract','discipline','leave') AND entity_id IN (SELECT id FROM contracts WHERE employee_id=$1 UNION SELECT id FROM discipline WHERE employee_id=$1 UNION SELECT id FROM leave_requests WHERE employee_id=$1))", [id])).rows
    await tx(async c => {
      await c.query("UPDATE employees SET first_name='Erased',last_name='employee',other_names=NULL,work_email=NULL,personal_email=NULL,phone=NULL,dob=NULL,gender=NULL,marital_status=NULL,nationality=NULL,address=NULL,emergency_name=NULL,emergency_phone=NULL,emergency_relation=NULL,national_id_enc=NULL,national_id_last3=NULL,kra_pin_enc=NULL,nssf_no_enc=NULL,sha_no_enc=NULL,bank_name=NULL,bank_branch=NULL,bank_account_enc=NULL,bank_last4=NULL,health_notes_enc=NULL,exit_reason=NULL WHERE id=$1", [id])
      await c.query('DELETE FROM documents WHERE id=ANY($1::uuid[])', [docs.map(x => x.id)]); await c.query('DELETE FROM discipline WHERE employee_id=$1', [id]); await c.query('DELETE FROM feedback WHERE employee_id=$1 OR from_employee_id=$1', [id]); await c.query('DELETE FROM change_requests WHERE employee_id=$1', [id]); await c.query('DELETE FROM letter_requests WHERE employee_id=$1', [id]); await c.query('DELETE FROM dsr_requests WHERE employee_id=$1', [id])
      await c.query("UPDATE payroll_lines SET employee_name='Erased employee' WHERE employee_id=$1", [id]); await c.query("UPDATE users SET active=false,email='erased-'||id||'@invalid.local',name='Erased' WHERE employee_id=$1", [id]); await audit(c, u, 'employee.erase', 'employee', id)
    })
    for (const x of docs) await d.storage.del(x.storage_key).catch(() => undefined); res.json({ ok: true })
  })
}
