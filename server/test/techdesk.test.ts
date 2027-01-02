import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { boot, ymd, addDays } from './helpers.js'

let h: Awaited<ReturnType<typeof boot>>
const S: Record<string, any> = {}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const sent: { cfg: any; payload: any }[] = []; let fail = ''; let n = 100
const techdesk = { async createTicket(cfg: any, payload: any) { if (fail) throw new Error(fail); sent.push({ cfg, payload }); return { id: 'td-' + n, number: ++n, status: 'open' } }, async ping(cfg: any) { if (fail) throw new Error(fail); return { organisation: 'Acme IT (' + cfg.url + ')' } } }
before(async () => {
  h = await boot(54404, 'd', { techdesk }); S.A = await h.register('Tdco Ltd', 'admin@tdco.co'); S.HR = await h.join(S.A, 'hr@tdco.co', 'hr')
  const emp = async (b: object) => { const r = await h.post(S.HR.token, '/api/employees', { probationMonths: 0, hireDate: ymd(-300), ...b }); assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body.id as string }
  S.boss = await emp({ firstName: 'Boss', lastName: 'Lady', workEmail: 'boss@tdco.co', startOnboarding: false }); S.emp = emp
  assert.equal((await h.patch(S.A, '/api/settings', { itEmail: 'it@tdco.co' })).status, 200)
})
after(async () => { await h.close() })

test('only the administrator connects TechDesk; the key is stored encrypted; addresses must be public https', async () => {
  const put = (tok: string, b: object) => h.put(tok, '/api/settings/techdesk', b)
  assert.equal((await put(S.HR.token, { url: 'https://techdesk.tdco.co', key: 'tdk_abcdefghijklmnop' })).status, 403)
  for (const url of ['http://techdesk.tdco.co', 'https://10.0.0.4', 'https://localhost', 'ftp://x.co', 'not a url']) assert.equal((await put(S.A, { url, key: 'tdk_abcdefghijklmnop' })).status, 400, url)
  assert.equal((await put(S.A, { url: 'https://techdesk.tdco.co' })).status, 400)                                                                    // no key yet
  assert.equal((await put(S.A, { url: 'https://techdesk.tdco.co/', key: 'tdk_abcdefghijklmnop' })).status, 200)
  const raw = (await h.db.pool.query('SELECT techdesk_url,techdesk_key_enc,techdesk_hook_secret FROM account_settings WHERE techdesk_url IS NOT NULL')).rows[0]; assert.equal(raw.techdesk_url, 'https://techdesk.tdco.co'); assert.ok(!raw.techdesk_key_enc.includes('tdk_abcdefghijklmnop')); assert.ok(raw.techdesk_hook_secret.length >= 40); S.secret = raw.techdesk_hook_secret
  const st = (await h.get(S.HR.token, '/api/settings/techdesk')).body; assert.deepEqual([st.connected, st.two_way, st.url], [true, true, 'https://techdesk.tdco.co']); assert.ok(!JSON.stringify(st).includes('tdk_') && !JSON.stringify(st).includes(S.secret))
  assert.equal((await put(S.A, { url: 'https://techdesk.tdco.co' })).status, 200)                                                                    // the key is kept when you change only the address
  const t = await h.post(S.A, '/api/settings/techdesk/test'); assert.equal(t.status, 200); assert.match(t.body.organisation, /Acme IT/); assert.equal((await h.post(S.HR.token, '/api/settings/techdesk/test')).status, 403)
  fail = 'TechDesk answered 401'; const bad = await h.post(S.A, '/api/settings/techdesk/test'); assert.equal(bad.status, 502); assert.match(bad.body.error, /401/); fail = ''
  assert.ok((await h.get(S.A, '/api/audit')).body.some((l: any) => l.action === 'techdesk.connect'))
})
test('a new starter and a leaver each become a TechDesk ticket with the IT tasks in it', async () => {
  sent.length = 0; h.mails.length = 0
  const id = await S.emp({ firstName: 'Zawadi', lastName: 'Mbeki', workEmail: 'zawadi@tdco.co', managerId: S.boss, hireDate: addDays(ymd(0), 5), startOnboarding: true }); await sleep(300); S.zawadi = id
  assert.equal(sent.length, 1); const p = sent[0].payload; assert.equal(sent[0].cfg.url, 'https://techdesk.tdco.co'); assert.equal(sent[0].cfg.key, 'tdk_abcdefghijklmnop')
  assert.deepEqual([p.title, p.category, p.source, p.requesterEmail], ['New starter: Zawadi Mbeki (EMP0002)', 'Onboarding', 'peopleos', 'boss@tdco.co']); assert.match(p.description, /joins on/); assert.match(p.description, /Laptop, phone and equipment issued/); assert.match(p.description, /Email and system accounts created/); assert.ok(!/Contract signed and filed/.test(p.description))   // only IT's tasks
  assert.equal(p.callbackUrl, `https://app.test/api/integrations/techdesk/${S.secret}`)
  const link = (await h.db.pool.query("SELECT * FROM techdesk_links WHERE employee_id=$1 AND kind='onboarding'", [id])).rows[0]; assert.equal(p.externalRef, link.id); assert.deepEqual([link.ticket_number, link.status, link.two_way], [101, 'open', true]); S.link = link.id
  assert.ok(!h.mails.some(m => m.to.includes('it@tdco.co')))                                                                                        // ticketed, so no separate email
  const view = (await h.get(S.HR.token, `/api/employees/${id}/techdesk`)).body; assert.deepEqual([view[0].kind, view[0].ticket_number, view[0].status], ['onboarding', 101, 'open'])
  sent.length = 0; assert.equal((await h.post(S.HR.token, `/api/employees/${id}/exit`, { exitDate: addDays(ymd(0), 30), reason: 'Resigned' })).status, 200); await sleep(300)
  assert.deepEqual([sent[0].payload.title, sent[0].payload.category], ['Leaver: Zawadi Mbeki (EMP0002)', 'Offboarding']); assert.match(sent[0].payload.description, /leaves on/); assert.match(sent[0].payload.description, /Company equipment returned/); S.offLink = sent[0].payload.externalRef
})
test('when IT resolves the ticket, the IT tasks are ticked off here, and reopened if the ticket is reopened', async () => {
  const hook = (secret: string, body: object) => h.api.post(`/api/integrations/techdesk/${secret}`).send(body)
  const tasks = async () => (await h.get(S.HR.token, `/api/employees/${S.zawadi}/tasks?kind=onboarding`)).body as any[]
  assert.equal((await hook(S.secret, { externalRef: S.link, status: 'in_progress', number: 101 })).status, 200); assert.ok((await tasks()).filter(t => t.owner_role === 'it').every(t => !t.done_at))
  assert.equal((await hook(S.secret, { externalRef: S.link, status: 'resolved', number: 101 })).status, 200)
  const t1 = await tasks(); assert.ok(t1.filter(t => t.owner_role === 'it').length >= 2 && t1.filter(t => t.owner_role === 'it').every(t => t.done_at && /TechDesk ticket TD-101/.test(t.note))); assert.ok(t1.filter(t => t.owner_role !== 'it').every(t => !t.done_at))       // only IT's tasks
  assert.equal((await h.get(S.HR.token, `/api/employees/${S.zawadi}/techdesk`)).body.find((l: any) => l.kind === 'onboarding').status, 'resolved')
  assert.equal((await hook(S.secret, { externalRef: S.link, status: 'open', number: 101 })).status, 200); assert.ok((await tasks()).filter(t => t.owner_role === 'it').every(t => !t.done_at))
  assert.equal((await hook(S.secret, { externalRef: S.link, status: 'closed' })).status, 200); assert.ok((await tasks()).filter(t => t.owner_role === 'it').every(t => t.done_at))
  // a hand-ticked task is left alone when a ticket is reopened
  const it = (await tasks()).find(t => t.owner_role === 'it')!; await h.db.pool.query("UPDATE employee_tasks SET note='Done by HR by hand' WHERE id=$1", [it.id]); await hook(S.secret, { externalRef: S.link, status: 'open' }); assert.ok((await tasks()).find(t => t.id === it.id)!.done_at)
  assert.ok((await h.get(S.A, '/api/audit')).body.some((l: any) => l.action === 'techdesk.status'))
  assert.equal((await hook('x'.repeat(48), { externalRef: S.link, status: 'resolved' })).status, 404); assert.equal((await hook(S.secret, { externalRef: '00000000-0000-4000-8000-000000000000', status: 'resolved' })).status, 404); assert.equal((await hook(S.secret, { externalRef: S.link, status: 'deleted' })).status, 400); assert.equal((await hook(S.secret, { status: 'resolved' })).status, 400)
  // another company's secret cannot touch this company's tickets
  const B = await h.register('Other Ltd', 'admin@other.co'); await h.put(B, '/api/settings/techdesk', { url: 'https://td.other.co', key: 'tdk_zzzzzzzzzzzzzzzz' }); const other = (await h.db.pool.query("SELECT techdesk_hook_secret s FROM account_settings WHERE techdesk_url='https://td.other.co'")).rows[0].s; assert.equal((await hook(other, { externalRef: S.offLink, status: 'resolved' })).status, 404)
})
test('if TechDesk cannot be reached the IT contact is emailed instead, and HR can send it again', async () => {
  sent.length = 0; h.mails.length = 0; fail = 'TechDesk answered 503'
  const id = await S.emp({ firstName: 'Neema', lastName: 'Okoth', workEmail: 'neema@tdco.co', startOnboarding: true }); await sleep(400)
  const link = (await h.db.pool.query("SELECT status,error FROM techdesk_links WHERE employee_id=$1", [id])).rows[0]; assert.equal(link.status, 'failed'); assert.match(link.error, /503/); const mail = h.mails.find(m => m.to.includes('it@tdco.co'))!; assert.match(mail.subject, /New starter: Neema Okoth/); assert.match(mail.text, /could not create the TechDesk ticket/)
  assert.equal((await h.post(S.HR.token, `/api/employees/${id}/techdesk/send`, { kind: 'onboarding' })).status, 502)
  fail = ''; const again = await h.post(S.HR.token, `/api/employees/${id}/techdesk/send`, { kind: 'onboarding' }); assert.equal(again.status, 200); assert.equal(sent.length, 1); assert.equal((await h.get(S.HR.token, `/api/employees/${id}/techdesk`)).body[0].status, 'open')
  assert.equal((await h.post(S.HR.token, `/api/employees/${id}/techdesk/send`, { kind: 'onboarding' })).status, 409); assert.equal((await h.post(S.HR.token, `/api/employees/${id}/techdesk/send`, { kind: 'offboarding' })).status, 400)     // no leaving checklist yet
})
test('a hired applicant gets a ticket too, and without a connection only the email is sent', async () => {
  sent.length = 0; const v = (await h.post(S.HR.token, '/api/vacancies', { title: 'Driver', headcount: 1 })).body.id, ap = (await h.post(S.HR.token, '/api/applicants', { vacancyId: v, name: 'Otieno Juma', email: 'juma@mail.co' })).body.id
  const of = (await h.post(S.HR.token, '/api/offers', { applicantId: ap, salary: 40000, startDate: addDays(ymd(0), 10) })).body.id; await h.patch(S.HR.token, `/api/offers/${of}`, { status: 'accepted' }); const hire = await h.post(S.HR.token, `/api/applicants/${ap}/hire`, {}); assert.equal(hire.status, 201); await sleep(300)
  assert.equal(sent.length, 1); assert.equal(sent[0].payload.title, `New starter: Otieno Juma (${hire.body.employee_no})`)
  assert.equal((await h.del(S.HR.token, '/api/settings/techdesk')).status, 403); assert.equal((await h.del(S.A, '/api/settings/techdesk')).status, 200); assert.equal((await h.get(S.A, '/api/settings/techdesk')).body.connected, false)
  sent.length = 0; h.mails.length = 0; await S.emp({ firstName: 'Last', lastName: 'One', workEmail: 'last@tdco.co', startOnboarding: true }); await sleep(300); assert.equal(sent.length, 0); assert.ok(h.mails.some(m => m.to.includes('it@tdco.co') && /New starter: Last One/.test(m.subject)))
})
