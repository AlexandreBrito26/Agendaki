import { signJwt } from './crypto.ts'
import { isUniqueViolation, type Db } from './db.ts'
import { badRequest, conflict, notFound, parseId, parseTime, unauthorized, Validator, type Body } from './http.ts'

// ------------------------------------------------------------------ conta

/** Slugs que colidiriam com rotas do frontend (a página pública fica em /{slug}). */
const RESERVED_SLUGS = new Set([
  'api', 'admin', 'app', 'login', 'entrar', 'register', 'cadastro', 'painel',
  'dashboard', 'agendamento', 'agendamentos', 'appointments', 'public', 'assets', 'static'])

interface Account { id: number; name: string; slug: string }
const session = async (b: Account, secret?: string) =>
  ({ token: await signJwt(b.id, secret), businessId: b.id, businessName: b.name, slug: b.slug })

// O bcrypt roda no Postgres (pgcrypto): mesmo formato do Spring Security e sem gastar CPU do Worker.
export async function register(db: Db, body: Body, secret?: string) {
  const v = new Validator(body)
  const name = v.text('businessName', { required: 'Informe o nome do negócio', max: 120, size: 'Nome muito longo' })
  const slug = v.text('slug', { required: 'Informe o slug', min: 3, max: 80, size: 'O slug deve ter entre 3 e 80 caracteres' })
  v.pattern('slug', slug, /^[a-z0-9]+(-[a-z0-9]+)*$/, 'Use apenas letras minúsculas, números e hífens')
  const email = v.email('email', 'Informe o e-mail')?.toLowerCase()
  const password = v.text('password', {
    required: 'Informe a senha', min: 8, max: 72, size: 'A senha deve ter entre 8 e 72 caracteres', trim: false })
  v.check()

  if (RESERVED_SLUGS.has(slug)) throw conflict('Este endereço (slug) é reservado, escolha outro')
  const [taken] = await db.query<{ email: boolean; slug: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM business WHERE owner_email = $1) AS email,
            EXISTS (SELECT 1 FROM business WHERE slug = $2) AS slug`, [email, slug])
  if (taken.email) throw conflict('Já existe uma conta com este e-mail')
  if (taken.slug) throw conflict('Este endereço (slug) já está em uso')

  try {
    const [b] = await db.query<Account>(
      `INSERT INTO business (name, slug, owner_email, password_hash)
       VALUES ($1, $2, $3, crypt($4, gen_salt('bf', 10))) RETURNING id::int AS id, name, slug`,
      [name, slug, email, password])
    return session(b, secret)
  } catch (e) {
    // corrida entre duas requisições com o mesmo e-mail/slug
    if (isUniqueViolation(e)) throw conflict('E-mail ou slug já cadastrado')
    throw e
  }
}

export async function login(db: Db, body: Body, secret?: string) {
  const v = new Validator(body)
  const email = v.email('email', 'Informe o e-mail')?.toLowerCase()
  const password = v.text('password', { required: 'Informe a senha', max: 1000, size: 'E-mail ou senha inválidos', trim: false })
  v.check()
  const [b] = await db.query<Account>(
    `SELECT id::int AS id, name, slug FROM business
     WHERE owner_email = $1 AND password_hash = crypt($2, password_hash)`, [email, password])
  if (!b) throw unauthorized('E-mail ou senha inválidos')
  return session(b, secret)
}

// ------------------------------------------------------------------ serviços

const SERVICE = 'id::int AS id, name, duration_min AS "durationMin", price_cents AS "priceCents", active'
const serviceNotFound = () => notFound('Serviço não encontrado')

function parseService(body: Body) {
  const v = new Validator(body)
  const name = v.text('name', { required: 'Informe o nome do serviço', max: 100, size: 'Nome muito longo' })
  const duration = v.int('durationMin', 'Informe a duração em minutos',
    5, 'A duração mínima é 5 minutos', 600, 'A duração máxima é 600 minutos')
  const price = v.int('priceCents', 'Informe o preço em centavos',
    0, 'O preço não pode ser negativo', 2147483647, 'Preço muito alto')
  v.check()
  return { name, duration, price, active: v.bool('active') }
}

export const listServices = (db: Db, businessId: number) =>
  db.query(`SELECT ${SERVICE} FROM service WHERE business_id = $1 ORDER BY name, id`, [businessId])

export async function getService(db: Db, businessId: number, id: number) {
  const [s] = await db.query(`SELECT ${SERVICE} FROM service WHERE id = $1 AND business_id = $2`, [id, businessId])
  if (!s) throw serviceNotFound()
  return s
}

export async function createService(db: Db, businessId: number, body: Body) {
  const s = parseService(body)
  const [row] = await db.query(
    `INSERT INTO service (business_id, name, duration_min, price_cents) VALUES ($1, $2, $3, $4) RETURNING ${SERVICE}`,
    [businessId, s.name, s.duration, s.price])
  return row
}

export async function updateService(db: Db, businessId: number, id: number, body: Body) {
  const s = parseService(body)
  const [row] = await db.query(
    `UPDATE service SET name = $3, duration_min = $4, price_cents = $5, active = COALESCE($6::boolean, active)
     WHERE id = $1 AND business_id = $2 RETURNING ${SERVICE}`,
    [id, businessId, s.name, s.duration, s.price, s.active])
  if (!row) throw serviceNotFound()
  return row
}

/** Desativa em vez de apagar, porque agendamentos antigos referenciam o serviço. */
export async function deactivateService(db: Db, businessId: number, id: number) {
  const rows = await db.query('UPDATE service SET active = FALSE WHERE id = $1 AND business_id = $2 RETURNING id', [id, businessId])
  if (!rows.length) throw serviceNotFound()
}

// ------------------------------------------------------------------ profissionais

interface Hours { weekday: number; startTime: string; endTime: string }
interface Professional { id: number; name: string; active: boolean; serviceIds: number[]; workingHours: Hours[] }

const PROFESSIONAL = `
  SELECT p.id::int AS id, p.name, p.active,
    COALESCE((SELECT json_agg(ps.service_id ORDER BY ps.service_id)
              FROM professional_service ps WHERE ps.professional_id = p.id), '[]'::json) AS "serviceIds",
    COALESCE((SELECT json_agg(json_build_object('weekday', w.weekday,
                'startTime', to_char(w.start_time, 'HH24:MI'), 'endTime', to_char(w.end_time, 'HH24:MI'))
                ORDER BY w.weekday, w.start_time)
              FROM working_hours w WHERE w.professional_id = p.id), '[]'::json) AS "workingHours"
  FROM professional p`
const professionalNotFound = () => notFound('Profissional não encontrado')

async function parseProfessional(db: Db, businessId: number, body: Body) {
  const v = new Validator(body)
  const name = v.text('name', { required: 'Informe o nome do profissional', max: 100, size: 'Nome muito longo' })
  v.check()
  const raw = body.serviceIds ?? []
  if (!Array.isArray(raw)) throw badRequest('Um ou mais serviços informados não existem')
  const serviceIds = [...new Set(raw.map(parseId))]
  if (serviceIds.length) {
    const found = serviceIds.includes(null) ? [] : await db.query(
      'SELECT id FROM service WHERE business_id = $1 AND id = ANY($2::bigint[])', [businessId, serviceIds])
    if (found.length !== serviceIds.length) throw badRequest('Um ou mais serviços informados não existem')
  }
  return { name, serviceIds, active: v.bool('active') }
}

export const listProfessionals = (db: Db, businessId: number) =>
  db.query<Professional>(`${PROFESSIONAL} WHERE p.business_id = $1 ORDER BY p.name, p.id`, [businessId])

export async function getProfessional(db: Db, businessId: number, id: number) {
  const [p] = await db.query<Professional>(`${PROFESSIONAL} WHERE p.id = $1 AND p.business_id = $2`, [id, businessId])
  if (!p) throw professionalNotFound()
  return p
}

export async function createProfessional(db: Db, businessId: number, body: Body) {
  const p = await parseProfessional(db, businessId, body)
  const [row] = await db.query<{ id: number }>(
    `WITH p AS (INSERT INTO professional (business_id, name) VALUES ($1, $2) RETURNING id),
          links AS (INSERT INTO professional_service (professional_id, service_id)
                    SELECT p.id, s FROM p, unnest($3::bigint[]) AS s)
     SELECT id::int AS id FROM p`, [businessId, p.name, p.serviceIds])
  return getProfessional(db, businessId, row.id)
}

export async function updateProfessional(db: Db, businessId: number, id: number, body: Body) {
  await getProfessional(db, businessId, id)
  const p = await parseProfessional(db, businessId, body)
  await db.transaction([
    ['UPDATE professional SET name = $2, active = COALESCE($3::boolean, active) WHERE id = $1', [id, p.name, p.active]],
    ['DELETE FROM professional_service WHERE professional_id = $1', [id]],
    ['INSERT INTO professional_service (professional_id, service_id) SELECT $1::bigint, s FROM unnest($2::bigint[]) AS s',
      [id, p.serviceIds]],
  ])
  return getProfessional(db, businessId, id)
}

/** Desativa em vez de apagar, porque agendamentos antigos referenciam o profissional. */
export async function deactivateProfessional(db: Db, businessId: number, id: number) {
  const rows = await db.query('UPDATE professional SET active = FALSE WHERE id = $1 AND business_id = $2 RETURNING id', [id, businessId])
  if (!rows.length) throw professionalNotFound()
}

export const getWorkingHours = async (db: Db, businessId: number, id: number) =>
  (await getProfessional(db, businessId, id)).workingHours

/** Substitui toda a grade semanal do profissional. Lista vazia = sem expediente. */
export async function replaceWorkingHours(db: Db, businessId: number, id: number, body: unknown) {
  await getProfessional(db, businessId, id)
  const invalid = () => badRequest('Cada janela precisa de weekday (0 a 6), startTime e endTime (HH:mm)')
  if (!Array.isArray(body)) throw invalid()
  const windows = body.map((w: Partial<Hours> | null): Hours => {
    const startTime = parseTime(w?.startTime)
    const endTime = parseTime(w?.endTime)
    const weekday = w?.weekday
    if (typeof weekday !== 'number' || !Number.isInteger(weekday) || weekday < 0 || weekday > 6 || !startTime || !endTime) {
      throw invalid()
    }
    return { weekday, startTime, endTime }
  }).sort((a, b) => a.weekday - b.weekday || a.startTime.localeCompare(b.startTime))

  windows.forEach((w, i) => {
    if (w.endTime <= w.startTime) throw badRequest('O horário de fim deve ser depois do início')
    const previous = windows[i - 1]
    if (previous?.weekday === w.weekday && w.startTime < previous.endTime) {
      throw badRequest('Há janelas de horário sobrepostas no mesmo dia')
    }
  })

  await db.transaction([
    ['DELETE FROM working_hours WHERE professional_id = $1', [id]],
    [`INSERT INTO working_hours (professional_id, weekday, start_time, end_time)
      SELECT $1::bigint, w.weekday, w."startTime", w."endTime"
      FROM json_to_recordset($2::json) AS w(weekday smallint, "startTime" time, "endTime" time)`,
      [id, JSON.stringify(windows)]],
  ])
  return windows
}
