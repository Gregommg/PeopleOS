// Loads the real screens (web/src) in a browser-like environment (jsdom) against the real server and a real PostgreSQL,
// then signs in as each kind of user and uses the screens. It is not a visual check, but it proves the screens render,
// call the right API endpoints, and that forms work end to end.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import EmbeddedPostgres from 'embedded-postgres'
import { JSDOM } from 'jsdom'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import type { Server } from 'node:http'

let pg: EmbeddedPostgres, server: Server, base = '', dom: JSDOM, App: any, createElement: any, createRoot: any
let doc: Document, win: any
const errors: string[] = []
const jar = new Map<string, string>(); const net = { offline: false }
const mails: { to: string[]; text: string }[] = []
const mailer = async (to: string[], _s: string, text: string) => { mails.push({ to, text }) }
const mpesa = { async stkPush() { return { checkoutRequestId: 'x' } }, async stkPushFor() { return { checkoutRequestId: 'x' } }, async check() {}, async registerC2B() {} }
const sms = { async send() { return { ok: true, id: 's' } } }
const store = new Map<string, Buffer>()
const storage = { kind: 'local' as const, async put(k: string, b: Buffer) { store.set(k, b) }, async get(k: string) { return store.get(k)! }, async del(k: string) { store.delete(k) } }
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const text = () => doc.body.textContent ?? ''
async function until(fn: () => boolean, what: string, ms = 8000) { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return; await sleep(40) } assert.fail(`Timed out waiting for: ${what}\nPage text: ${text().replace(/\s+/g, ' ').slice(0, 600)}`) }
const see = (t: string) => until(() => text().includes(t), `"${t}"`)
const q = (sel: string): any[] => [...doc.querySelectorAll(sel)]
async function click(label: string, sel = 'button, a.btn, tr.link, .chip') {
  await until(() => !!q(sel).find(e => e.textContent?.trim() === label) || !!q(sel).find(e => e.textContent?.includes(label)), `button "${label}"`)
  const el = q(sel).find(e => e.textContent?.trim() === label) ?? q(sel).find(e => e.textContent?.includes(label)); el.dispatchEvent(new win.MouseEvent('click', { bubbles: true })); await sleep(60)
}
async function clickRow(label: string) { await until(() => !!q('tr.link').find(e => e.textContent?.includes(label)), `row "${label}"`); q('tr.link').find(e => e.textContent?.includes(label)).dispatchEvent(new win.MouseEvent('click', { bubbles: true })); await sleep(60) }
const sheet = (): ParentNode => doc.querySelector('.sheet') ?? doc   // when a dialog is open, fields are looked up inside it first
async function type(labelStart: string, value: string, scope0?: ParentNode) {
  const scope = scope0 ?? sheet()
  await until(() => !![...scope.querySelectorAll('label')].find((l: any) => l.textContent?.startsWith(labelStart)), `field "${labelStart}"`)
  const l: any = [...scope.querySelectorAll('label')].find((x: any) => x.textContent?.startsWith(labelStart)); const el = l.querySelector('input,textarea,select')
  if (el.tagName === 'SELECT') { el.value = value; el.dispatchEvent(new win.Event('change', { bubbles: true })) }
  else { const proto = el.tagName === 'TEXTAREA' ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value); el.dispatchEvent(new win.Event('input', { bubbles: true })) }
  await sleep(20)
}
const pick = async (labelStart: string, optionText: string) => { await until(() => !![...sheet().querySelectorAll('label')].find((x: any) => x.textContent?.startsWith(labelStart)), `select "${labelStart}"`); const l: any = [...sheet().querySelectorAll('label')].find((x: any) => x.textContent?.startsWith(labelStart)); const o = [...l.querySelectorAll('option')].find((x: any) => x.textContent.includes(optionText)); assert.ok(o, `option "${optionText}" in "${labelStart}"`); await type(labelStart, o.value) }
async function closeModal() { const x = q('.modalx')[0]; if (x) { x.dispatchEvent(new win.MouseEvent('click', { bubbles: true })); await sleep(60) } }
let root: any
async function mount() { if (root) { root.unmount(); await sleep(50) } doc.body.innerHTML = '<div id="root"></div>'; root = createRoot(doc.getElementById('root')); root.render(createElement(App)); await sleep(100) }
async function openAs(token: string) {
  if (root) { root.unmount(); await sleep(50) }
  win.localStorage.clear(); win.localStorage.setItem('peopleos_token', token); win.location.hash = ''
  doc.body.innerHTML = '<div id="root"></div>'; root = createRoot(doc.getElementById('root')); root.render(createElement(App)); await sleep(100)
}
const api = (p: string, tok: string, body?: object, method?: string) => fetch(base + '/api' + p, { method: method ?? (body ? 'POST' : 'GET'), headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok }, body: body ? JSON.stringify(body) : undefined }).then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) as any }))
const pub = (p: string, body: object) => fetch(base + '/api' + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async r => ({ status: r.status, body: await r.json() as any }))

before(async () => {
  pg = new EmbeddedPostgres({ databaseDir: fs.mkdtempSync(path.join(os.tmpdir(), 'po-pg-ui-')), user: 'rf', password: 'rf', port: 54403, persistent: false })
  await pg.initialise(); await pg.start(); await pg.createDatabase('peopleos')
  Object.assign(process.env, { DATABASE_URL: 'postgres://rf:rf@localhost:54403/peopleos', JWT_SECRET: 'u'.repeat(40), NODE_ENV: 'test', MPESA_CALLBACK_SECRET: 'cbsecret-123456', APP_URL: 'https://app.test', TZ: 'UTC' })
  const { migrate } = await import('../src/db.js'); await migrate()
  server = (await import('../src/app.js')).createApp({ mailer, mpesa, sms, storage }).listen(0); base = `http://localhost:${(server.address() as any).port}`
  dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: base + '/', pretendToBeVisual: true }); win = dom.window; doc = win.document
  const g: any = globalThis; const realFetch = globalThis.fetch.bind(globalThis)
  for (const k of ['window', 'document', 'HTMLElement', 'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'localStorage', 'location', 'requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle', 'MutationObserver', 'DOMParser', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'FormData', 'File', 'Blob']) { try { Object.defineProperty(g, k, { value: k === 'window' ? win : (win as any)[k], configurable: true, writable: true }) } catch { /* already defined by Node */ } }
  Object.defineProperty(g, 'navigator', { value: win.navigator, configurable: true }); g.self = win
  g.addEventListener = win.addEventListener.bind(win); g.removeEventListener = win.removeEventListener.bind(win); g.dispatchEvent = win.dispatchEvent.bind(win); g.IS_REACT_ACT_ENVIRONMENT = false
  // a cookie jar like a real browser's, so the long-lived sign-in cookie can be tested; `offline` simulates having no connection
  g.fetch = async (u: any, o: any = {}) => {
    if (net.offline) throw new TypeError('fetch failed')
    const headers = new Headers(o.headers); if (jar.size) headers.set('Cookie', [...jar].map(([k, v]) => `${k}=${v}`).join('; '))
    const r = await realFetch(typeof u === 'string' && u.startsWith('/') ? base + u : u, { ...o, headers })
    for (const c of (r.headers as any).getSetCookie?.() ?? []) { const [pair, ...attrs] = c.split(';'); const i = pair.indexOf('='); const name = pair.slice(0, i).trim(), val = pair.slice(i + 1).trim()
      const dead = val === '' || attrs.some((a: string) => /max-age=0/i.test(a)) || attrs.some((a: string) => /expires=/i.test(a) && Date.parse(a.split('=')[1]) < Date.now()); if (dead) jar.delete(name); else jar.set(name, val) }
    return r
  }
  const origErr = console.error; console.error = (...a: any[]) => { const m = a.map(String).join(' '); if (!/not implemented|ReactDOMTestUtils|act\(/.test(m)) errors.push(m); origErr(...a) }
  const web = path.resolve(import.meta.dirname, '../../web')
  ;({ createRoot } = await import(path.join(web, 'node_modules/react-dom/client.js'))); const R: any = await import(path.join(web, 'node_modules/react/index.js')); createElement = R.createElement; g.React = R.default ?? R   // the test runner compiles the screens with the classic JSX setting
  App = (await import(path.join(web, 'src/App.tsx'))).default
})
after(async () => { if (root) root.unmount(); await sleep(500); try { win.close() } catch { /* already closed */ } (server as any)?.closeAllConnections?.(); server?.close(); await sleep(200); const { pool } = await import('../src/db.js'); await pool.end(); await pg.stop() })


const S: Record<string, any> = {}
const tokenFrom = (email: string) => mails.filter(m => m.to.includes(email)).at(-1)!.text.match(/token=([\w-]+)/)![1]
const nav = (label: string) => click(label, 'nav.navlinks button')
const tab = (label: string) => click(label, 'div.tabs button')
const addDays = (n: number) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10)

test('a demo company: every screen opens and shows real data', async () => {
  const r = await pub('/auth/register', { accountName: 'UI Co', name: 'Dee Admin', email: 'ui@try.co', password: 'longenough1', demo: true, planCode: 'standard' }); assert.equal(r.status, 201); S.token = r.body.token
  await openAs(S.token); await see('Waiting for you'); await see('People by department')
  await nav('People'); await see('Add an employee'); await see('Peter Otieno'); await clickRow('Peter Otieno'); await see('Show the numbers'); await click('Show the numbers'); await see('0011223344'); await tab('Pay'); await see('Change salary'); await tab('History'); await see('hire'); await tab('Tasks'); await tab('Contracts'); await see('Add contract'); await tab('Equipment'); await see('Issue'); await tab('Growth'); await see('Skills'); await closeModal()
  await nav('Leave'); await see('Ask for leave'); await tab('To approve'); await see('David Mutua (Demo)'); await click('Approve'); await see('Nothing waiting.'); await tab('Who is away'); await tab('Everyone'); await see('Adjust someone')
  await nav('Attendance'); await see('Clock in'); await click('Clock in'); await see('You are clocked in.'); await tab('Problems'); await see('Late arrivals'); await tab('Summary'); await tab('Add or import'); await see('paper register')
  await nav('Payroll'); await see('does not pay anyone'); await clickRow(' 20'); await see('Approve and release payslips'); await click('Approve and release payslips'); await see('Someone else must approve'); await closeModal(); await tab('Statutory rates'); await see('PAYE bands'); await tab('Pay items'); await see('House allowance')
  await nav('Payslips'); await see('My payslips'); await see('No payslip has been released yet.')
  await nav('Hiring'); await see('Sales Executive (Demo)'); await tab('Applicants'); await see('Kamau Njoroge (Demo)'); await clickRow('Lucy Chebet (Demo)'); await see('Offer accepted'); await closeModal(); await tab('Interviews')
  await nav('Performance'); await see('annual review (Demo)'); await tab('Objectives'); await see('Deliver the annual plan (Demo)'); await tab('Feedback'); await tab('Review cycles')
  await nav('My tasks'); await see('Joining and leaving tasks'); await nav('Policies'); await see('Code of conduct (Demo)'); await nav('Requests'); await see('Changes to bank and identity details'); await nav('My record'); await see('Update my contact details'); await see('Download everything held about me')
  await nav('Reports'); await see('By department'); await tab('Leave'); await see('Annual leave'); await tab('Payroll cost'); await tab('Downloads'); await see('All employees')
  await nav('Company setup'); await see('Departments'); await tab('Leave types'); await see('Annual leave'); await see('Employment Act'); await tab('Holidays'); await see('Labour Day'); await tab('Shifts and locations'); await see('Office hours'); await tab('Checklists'); await until(() => q('input').some((i: any) => i.value === 'Contract signed and filed'), 'the joining checklist')
  await nav('Settings'); await see('Company name on payslips'); await see('TechDesk (your IT helpdesk)'); await see('Not connected.'); await tab('Logins'); await see('Invite by email'); await tab('Privacy requests'); await tab('Activity log'); await see('This cannot be edited')
  await nav('Subscription'); await see('Pay or change plan')
  assert.deepEqual(errors, [], errors.join(' | ').slice(0, 900))
})

test('adding an employee and a department through the screens', async () => {
  await openAs(S.token); await nav('Company setup'); await type('New department', 'Legal'); await click('Add', 'button'); await see('Legal')
  await nav('People'); await click('Add an employee'); await type('First name', 'Zawadi'); await type('Last name', 'Mbeki'); await type('Work email', 'zawadi@try.co'); await type('Basic salary', '65000'); await pick('Department', 'Legal'); await click('Add employee'); await see('Zawadi Mbeki'); await see('Show the numbers')
  const list = await api('/employees', S.token); assert.ok(list.body.some((e: any) => e.name === 'Zawadi Mbeki' && e.department === 'Legal' && e.base_salary === 65000)); S.zawadi = list.body.find((e: any) => e.name === 'Zawadi Mbeki').id
  await click('Give a login'); await sleep(300); const inv = mails.find(m => m.to.includes('zawadi@try.co')); assert.ok(inv)
  assert.deepEqual(errors, [], errors.join(' | ').slice(0, 900))
})

test('an employee sees only their own things and can ask for leave', async () => {
  const acc = await pub('/auth/accept-invite', { token: tokenFrom('zawadi@try.co'), name: 'Zawadi Mbeki', password: 'longenough1' }); assert.equal(acc.status, 201); S.emp = acc.body.token
  await openAs(S.emp); await see('Today'); const links = q('nav.navlinks button').map((b: any) => b.textContent); assert.ok(links.includes('Leave') && links.includes('Payslips') && links.includes('My record')); assert.ok(!links.includes('Payroll') && !links.includes('Company setup') && !links.includes('Settings') && !links.includes('People'))
  await nav('Leave'); await see('Ask for leave'); let d = addDays(8); while (![2, 3, 4].includes(new Date(d + 'T00:00:00Z').getUTCDay())) d = new Date(Date.parse(d) + 864e5).toISOString().slice(0, 10)
  await pick('Type', 'Annual leave'); await type('First day', d); await type('Last day', d); await click('Send'); await see('Sent for approval'); await see('Annual leave')
  const mine = await api('/leave/requests?mine=1', S.emp); assert.equal(mine.body.length, 1); assert.equal(mine.body[0].status, 'pending')
  await nav('My record'); await see('Zawadi Mbeki'); await see('Change my bank or tax details'); await nav('Payslips'); await see('No payslip has been released yet.')
  assert.equal((await api('/payroll/periods', S.emp)).status, 403); assert.equal((await api('/employees', S.emp)).status, 403)
  assert.deepEqual(errors, [], errors.join(' | ').slice(0, 900))
})
