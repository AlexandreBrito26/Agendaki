/** Erro de negócio com status HTTP associado. */
export class ApiException extends Error {
  status: number
  fields: Record<string, string>
  constructor(status: number, message: string, fields: Record<string, string> = {}) {
    super(message)
    this.status = status
    this.fields = fields
  }
}
export const badRequest = (m: string) => new ApiException(400, m)
export const unauthorized = (m: string) => new ApiException(401, m)
export const notFound = (m: string) => new ApiException(404, m)
export const conflict = (m: string) => new ApiException(409, m)

export type Body = Record<string, unknown>

export async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json()
  } catch {
    throw badRequest('Corpo da requisição inválido (confira formatos como horário HH:mm)')
  }
}

export async function readBody(request: Request): Promise<Body> {
  const body = await readJson(request)
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw badRequest('Corpo da requisição inválido (confira formatos como horário HH:mm)')
  }
  return body as Body
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const TIME = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/

/** "HH:mm" (segundos são descartados) ou null se inválido. */
export const parseTime = (v: unknown) => (typeof v === 'string' && TIME.test(v) ? v.slice(0, 5) : null)

/** "YYYY-MM-DD" de um dia que existe, ou null. */
export function parseDate(v: unknown) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null
  const d = new Date(`${v}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v) ? v : null
}

export const parseId = (v: unknown) => {
  const n = typeof v === 'string' && /^\d{1,15}$/.test(v) ? Number(v) : v
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : null
}

/** Junta os erros de todos os campos e responde 400 "Dados inválidos", como a API em Java. */
export class Validator {
  private errors: Record<string, string> = {}
  private body: Body
  constructor(body: Body) { this.body = body }

  private fail(field: string, message: string) { this.errors[field] ??= message }

  text(field: string, o: { required: string; min?: number; max: number; size: string; trim?: boolean }) {
    const v = this.body[field]
    if (typeof v !== 'string' || !v.trim()) { this.fail(field, o.required); return '' }
    const text = o.trim === false ? v : v.trim()
    if (text.length > o.max || text.length < (o.min ?? 0)) this.fail(field, o.size)
    return text
  }

  pattern(field: string, value: string, regex: RegExp, message: string) {
    if (value && !regex.test(value)) this.fail(field, message)
  }

  email(field: string, required?: string) {
    const v = this.body[field]
    if (v == null || (typeof v === 'string' && !v.trim())) {
      if (required) this.fail(field, required)
      return null
    }
    const email = typeof v === 'string' ? v.trim() : ''
    if (!EMAIL.test(email)) this.fail(field, 'E-mail inválido')
    else if (email.length > 160) this.fail(field, 'E-mail muito longo')
    return email
  }

  int(field: string, required: string, min: number, minMessage: string, max: number, maxMessage: string) {
    const v = this.body[field]
    if (typeof v !== 'number' || !Number.isInteger(v)) { this.fail(field, required); return 0 }
    if (v < min) this.fail(field, minMessage)
    if (v > max) this.fail(field, maxMessage)
    return v
  }

  parsed<T>(field: string, parse: (v: unknown) => T | null, message: string): T {
    const v = parse(this.body[field])
    if (v === null) this.fail(field, message)
    return v as T
  }

  /** Opcional: null = não mexer. */
  bool(field: string) {
    const v = this.body[field]
    return typeof v === 'boolean' ? v : null
  }

  check() {
    if (Object.keys(this.errors).length) throw new ApiException(400, 'Dados inválidos', this.errors)
  }
}
