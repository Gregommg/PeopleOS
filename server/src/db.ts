import pg from 'pg'
import fs from 'node:fs'

pg.types.setTypeParser(1700, v => parseFloat(v)) // numeric -> number (money and quantities)
pg.types.setTypeParser(20, v => parseInt(v, 10)) // bigint (counts) -> number
export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 })
// A database that drops an idle connection (Neon does this when it goes to sleep) must not crash the server: the pool simply opens a new one.
pool.on('error', e => { if (process.env.NODE_ENV !== 'test') console.error('Idle database connection dropped:', e.message) })
export type Q = pg.Pool | pg.PoolClient

export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect()
  try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r }
  catch (e) { await c.query('ROLLBACK'); throw e }
  finally { c.release() }
}
export async function migrate() {
  await pool.query(fs.readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'))
}
