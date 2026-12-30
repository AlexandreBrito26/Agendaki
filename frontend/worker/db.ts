import { neon } from '@neondatabase/serverless'

export type Statement = [text: string, params: unknown[]]
export interface Db {
  query<T>(text: string, params?: unknown[]): Promise<T[]>
  transaction(statements: Statement[]): Promise<void>
}

export function connect(url: string | undefined): Db {
  if (!url) throw new Error('DATABASE_URL não configurada')
  const sql = neon(url)
  return {
    query: async <T>(text: string, params: unknown[] = []) => (await sql.query(text, params)) as T[],
    transaction: async statements => {
      await sql.transaction(statements.map(([text, params]) => sql.query(text, params)))
    },
  }
}

const code = (e: unknown) => (e as { code?: string } | null)?.code
export const isUniqueViolation = (e: unknown) => code(e) === '23505'
/** Constraint EXCLUDE: o profissional já tem um agendamento que se sobrepõe. */
export const isOverlap = (e: unknown) => code(e) === '23P01'
