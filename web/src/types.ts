export type Role = 'admin' | 'hr' | 'payroll' | 'finance' | 'manager' | 'employee' | 'auditor'
export type Me = { id: string; name: string; email: string; role: Role; is_platform: boolean; must_change_password: boolean; mfa_enabled: boolean; unread: number; employee: { id: string; employee_no: string; name: string; reports: number } | null; sub: { state: string; periodEnd: string; planCode: string; demo: boolean; account?: string } }
export const isHr = (r: Role) => r === 'admin' || r === 'hr'
export const seesPay = (r: Role) => ['admin', 'hr', 'payroll', 'finance'].includes(r)
export const isOffice = (r: Role) => ['admin', 'hr', 'payroll', 'finance', 'auditor'].includes(r)
