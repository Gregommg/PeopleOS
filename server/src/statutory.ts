/**
 * Kenyan payroll deductions as DATED, EDITABLE tables (not hard-coded rules). The first table is seeded from published 2026 figures
 * (PAYE bands and personal relief; NSSF 6% on earnings between 9,000 and 108,000; SHIF 2.75% with a 300 minimum; Affordable Housing Levy 1.5% each;
 * NITA 50 a month). Rates change: have your accountant confirm them before anyone is paid, and add a new table when the law changes.
 */
export type Band = { upTo: number | null; rate: number }
export type StatParams = {
  paye: { bands: Band[]; personal_relief: number; insurance_relief_rate: number; insurance_relief_max: number }
  nssf: { rate: number; lower_limit: number; upper_limit: number }
  sha: { rate: number; minimum: number; deductible_for_paye: boolean }
  housing: { rate_employee: number; rate_employer: number; deductible_for_paye: boolean }
  nita: { per_employee: number }
}
export const DEFAULT_PARAMS: StatParams = {
  paye: { bands: [{ upTo: 24000, rate: 0.1 }, { upTo: 32333, rate: 0.25 }, { upTo: 500000, rate: 0.3 }, { upTo: 800000, rate: 0.325 }, { upTo: null, rate: 0.35 }], personal_relief: 2400, insurance_relief_rate: 0.15, insurance_relief_max: 5000 },
  nssf: { rate: 0.06, lower_limit: 9000, upper_limit: 108000 },
  sha: { rate: 0.0275, minimum: 300, deductible_for_paye: true },
  housing: { rate_employee: 0.015, rate_employer: 0.015, deductible_for_paye: true },
  nita: { per_employee: 50 },
}
export const DEFAULT_EFFECTIVE_FROM = '2026-02-01'
export const DEFAULT_NOTE = 'Starting figures from published 2026 guidance (PAYE bands, NSSF phase 4 limits, SHIF, Affordable Housing Levy), entered 16 December 2026. Confirm with your accountant or KRA, NSSF and SHA before paying staff.'
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100

export function validateParams(p: any): string[] {
  const e: string[] = [], num = (v: unknown, min = 0, max = Infinity) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max
  const b = p?.paye?.bands
  if (!Array.isArray(b) || b.length < 1 || b.length > 12) e.push('Give between 1 and 12 PAYE bands')
  else { let prev = 0; b.forEach((x: any, i: number) => { if (!num(x.rate, 0, 1)) e.push(`Band ${i + 1}: the rate must be between 0 and 1 (for example 0.3 for 30%)`); const last = i === b.length - 1; if (last) { if (x.upTo !== null) e.push('The last PAYE band must have no upper limit') } else { if (!num(x.upTo, 1)) e.push(`Band ${i + 1}: the upper limit must be a positive number`); else { if (x.upTo <= prev) e.push(`Band ${i + 1}: the limits must go up`); prev = x.upTo } } }) }
  if (!num(p?.paye?.personal_relief, 0, 1e6)) e.push('Personal relief must be a number'); if (!num(p?.paye?.insurance_relief_rate, 0, 1)) e.push('Insurance relief rate must be between 0 and 1'); if (!num(p?.paye?.insurance_relief_max, 0, 1e6)) e.push('Insurance relief maximum must be a number')
  if (!num(p?.nssf?.rate, 0, 0.5)) e.push('NSSF rate must be between 0 and 0.5'); if (!num(p?.nssf?.lower_limit, 0)) e.push('NSSF lower limit must be a number'); if (!num(p?.nssf?.upper_limit, 0) || p?.nssf?.upper_limit < p?.nssf?.lower_limit) e.push('NSSF upper limit must be at least the lower limit')
  if (!num(p?.sha?.rate, 0, 0.2)) e.push('SHIF rate must be between 0 and 0.2'); if (!num(p?.sha?.minimum, 0)) e.push('SHIF minimum must be a number'); if (typeof p?.sha?.deductible_for_paye !== 'boolean') e.push('Say whether SHIF is deducted before PAYE')
  if (!num(p?.housing?.rate_employee, 0, 0.2) || !num(p?.housing?.rate_employer, 0, 0.2)) e.push('Housing levy rates must be between 0 and 0.2'); if (typeof p?.housing?.deductible_for_paye !== 'boolean') e.push('Say whether the housing levy is deducted before PAYE')
  if (!num(p?.nita?.per_employee, 0, 100000)) e.push('NITA per employee must be a number')
  return e
}
export type StatInput = { base: number; premium?: number }
export type StatResult = { nssf_ee: number; nssf_er: number; sha: number; housing_ee: number; housing_er: number; nita: number; taxable: number; paye_before_relief: number; personal_relief: number; insurance_relief: number; paye: number }
/** `base` is the month's taxable cash earnings. Insurance `premium` is what the employee paid for life or health insurance this month (relief is a share of it). */
export function computeStatutory(p: StatParams, i: StatInput): StatResult {
  const base = Math.max(0, i.base)
  const t1 = p.nssf.rate * Math.min(base, p.nssf.lower_limit), t2 = p.nssf.rate * Math.max(0, Math.min(base, p.nssf.upper_limit) - p.nssf.lower_limit)
  const nssf = r2(t1 + t2), sha = base > 0 ? r2(Math.max(p.sha.minimum, p.sha.rate * base)) : 0
  const housing_ee = r2(p.housing.rate_employee * base), housing_er = r2(p.housing.rate_employer * base)
  const taxable = Math.max(0, r2(base - nssf - (p.sha.deductible_for_paye ? sha : 0) - (p.housing.deductible_for_paye ? housing_ee : 0)))
  let tax = 0, prev = 0; for (const b of p.paye.bands) { const top = b.upTo ?? Infinity; if (taxable > prev) tax += (Math.min(taxable, top) - prev) * b.rate; prev = top; if (taxable <= top) break }
  const before = r2(tax), personal = Math.min(before, p.paye.personal_relief), insurance = Math.min(Math.max(0, before - personal), r2(Math.min(p.paye.insurance_relief_rate * (i.premium ?? 0), p.paye.insurance_relief_max)))
  return { nssf_ee: nssf, nssf_er: nssf, sha, housing_ee, housing_er, nita: base > 0 ? p.nita.per_employee : 0, taxable, paye_before_relief: before, personal_relief: r2(personal), insurance_relief: r2(insurance), paye: r2(Math.max(0, before - personal - insurance)) }
}
