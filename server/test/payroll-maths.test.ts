import test from 'node:test'
import assert from 'node:assert/strict'
import { computeStatutory, DEFAULT_PARAMS, validateParams } from '../src/statutory.js'

// Worked examples from published 2026 Kenyan payroll guides (gross pay in KSh a month; NSSF + SHIF + housing levy deducted before PAYE).
test('PAYE, NSSF, SHIF and housing levy: published worked examples', () => {
  const a = computeStatutory(DEFAULT_PARAMS, { base: 100000 }); assert.deepEqual([a.nssf_ee, a.sha, a.housing_ee, a.taxable, a.paye_before_relief, a.paye], [6000, 2750, 1500, 89750, 21708.35, 19308.35]); assert.equal(a.nssf_er, 6000); assert.equal(a.housing_er, 1500); assert.equal(a.nita, 50)
  const b = computeStatutory(DEFAULT_PARAMS, { base: 50000 }); assert.deepEqual([b.nssf_ee, b.sha, b.housing_ee, b.taxable, b.paye], [3000, 1375, 750, 44875, 5845.85])
  const c = computeStatutory(DEFAULT_PARAMS, { base: 300000 }); assert.deepEqual([c.nssf_ee, c.sha, c.housing_ee, c.taxable, c.paye], [6480, 8250, 4500, 280770, 76614.35])           // NSSF stops at the upper limit
  const d = computeStatutory(DEFAULT_PARAMS, { base: 20000 }); assert.deepEqual([d.nssf_ee, d.sha, d.housing_ee, d.taxable, d.paye_before_relief, d.paye], [1200, 550, 300, 17950, 1795, 0])                           // personal relief wipes out a small tax bill
  const e = computeStatutory(DEFAULT_PARAMS, { base: 8000 }); assert.equal(e.sha, 300)                                                                                                    // the SHIF minimum
  const z = computeStatutory(DEFAULT_PARAMS, { base: 0 }); assert.deepEqual([z.nssf_ee, z.sha, z.nita, z.paye], [0, 0, 0, 0])
})
test('NSSF tiers, relief for insurance premiums, the top tax bands, and what happens if SHIF is not deductible', () => {
  const t = computeStatutory(DEFAULT_PARAMS, { base: 9000 }); assert.equal(t.nssf_ee, 540)
  const ins = computeStatutory(DEFAULT_PARAMS, { base: 100000, premium: 10000 }); assert.equal(ins.insurance_relief, 1500); assert.equal(ins.paye, 19308.35 - 1500)
  const cap = computeStatutory(DEFAULT_PARAMS, { base: 100000, premium: 100000 }); assert.equal(cap.insurance_relief, 5000)
  const big = computeStatutory(DEFAULT_PARAMS, { base: 1000000 }); assert.equal(big.paye, 292740.35); const more = computeStatutory(DEFAULT_PARAMS, { base: 1800000 }); assert.ok(more.paye > big.paye)
  const alt = { ...DEFAULT_PARAMS, sha: { ...DEFAULT_PARAMS.sha, deductible_for_paye: false } }; const x = computeStatutory(alt, { base: 80000 }); assert.equal(x.taxable, 74000); assert.equal(x.paye_before_relief, 16983.35)
})
test('statutory tables are validated before they can be saved', () => {
  assert.deepEqual(validateParams(DEFAULT_PARAMS), [])
  const bad = JSON.parse(JSON.stringify(DEFAULT_PARAMS)); bad.paye.bands[1].upTo = 1000; assert.ok(validateParams(bad).some(m => /limits must go up/.test(m)))
  const bad2 = JSON.parse(JSON.stringify(DEFAULT_PARAMS)); bad2.paye.bands[4].upTo = 9e6; assert.ok(validateParams(bad2).some(m => /no upper limit/.test(m)))
  const bad3 = JSON.parse(JSON.stringify(DEFAULT_PARAMS)); bad3.nssf.upper_limit = 100; assert.ok(validateParams(bad3).some(m => /upper limit/.test(m)))
  const bad4 = JSON.parse(JSON.stringify(DEFAULT_PARAMS)); bad4.sha.rate = 5; assert.ok(validateParams(bad4).some(m => /SHIF rate/.test(m)))
  assert.ok(validateParams({}).length > 3)
})
