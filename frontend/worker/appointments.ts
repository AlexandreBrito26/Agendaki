import { hashToken, newToken } from './crypto.ts'
import { isOverlap, type Db } from './db.ts'
import { badRequest, conflict, notFound, parseDate, parseId, parseTime, Validator, type Body } from './http.ts'

const STEP_MINUTES = 15 // de quantos em quantos minutos os horários são oferecidos
const MAX_DAYS_AHEAD = 60 // até quantos dias à frente o cliente pode agendar

const slotTaken = () => conflict('Este horário não está mais disponível')
const businessNotFound = () => notFound('Negócio não encontrado')
const appointmentNotFound = () => notFound('Agendamento não encontrado')

// ------------------------------------------------------------------ consulta

interface Appointment {
  id: number
  serviceId: number
  professionalId: number
  status: 'CONFIRMED' | 'CANCELLED'
  [field: string]: unknown
}

/** date/startTime/endTime no fuso do negócio (para exibir); startsAt/endsAt em UTC. */
const APPOINTMENT = `
  a.id::int AS id, a.service_id::int AS "serviceId", s.name AS "serviceName",
  a.professional_id::int AS "professionalId", p.name AS "professionalName",
  a.customer_name AS "customerName", a.customer_phone AS "customerPhone",
  to_char(a.starts_at AT TIME ZONE b.timezone, 'YYYY-MM-DD') AS date,
  to_char(a.starts_at AT TIME ZONE b.timezone, 'HH24:MI') AS "startTime",
  to_char(a.ends_at AT TIME ZONE b.timezone, 'HH24:MI') AS "endTime",
  to_char(a.starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "startsAt",
  to_char(a.ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "endsAt",
  a.status`
const JOINS = `
  JOIN business b ON b.id = a.business_id
  JOIN service s ON s.id = a.service_id
  JOIN professional p ON p.id = a.professional_id`

// ------------------------------------------------------------------ horários livres

interface SlotQuery { professionalId: number; duration: number; timezone: string; date: string; excludeId?: number }

/**
 * Horário livre = janela de trabalho do profissional naquele dia da semana
 * − agendamentos confirmados − horários no passado, respeitando a duração do serviço.
 * excludeId: agendamento a ignorar (na remarcação o cliente pode sobrepor o próprio horário).
 */
async function freeSlots(db: Db, q: SlotQuery) {
  const rows = await db.query<{ slot: string }>(
    `SELECT to_char(slot.local, 'HH24:MI') AS slot
     FROM working_hours w
     CROSS JOIN LATERAL generate_series($2::date + w.start_time,
       $2::date + w.end_time - make_interval(mins => $3::int), make_interval(mins => $5::int)) AS slot(local)
     CROSS JOIN LATERAL (SELECT slot.local AT TIME ZONE $4::text AS starts,
       slot.local AT TIME ZONE $4::text + make_interval(mins => $3::int) AS ends) t
     WHERE w.professional_id = $1
       AND w.weekday = EXTRACT(DOW FROM $2::date)
       AND $2::date <= (now() AT TIME ZONE $4::text)::date + $6::int
       AND t.starts > now()
       AND NOT EXISTS (SELECT 1 FROM appointment a
         WHERE a.professional_id = $1 AND a.status = 'CONFIRMED' AND a.id IS DISTINCT FROM $7::bigint
           AND a.starts_at < t.ends AND a.ends_at > t.starts)
     ORDER BY slot.local`,
    [q.professionalId, q.date, q.duration, q.timezone, STEP_MINUTES, MAX_DAYS_AHEAD, q.excludeId ?? null])
  return rows.map(r => r.slot)
}

// ------------------------------------------------------------------ público

export async function catalog(db: Db, slug: string) {
  const [row] = await db.query(
    `SELECT b.name AS "businessName", b.slug, b.timezone,
       COALESCE((SELECT json_agg(json_build_object('id', s.id, 'name', s.name,
                   'durationMin', s.duration_min, 'priceCents', s.price_cents) ORDER BY s.name, s.id)
                 FROM service s WHERE s.business_id = b.id AND s.active), '[]'::json) AS services,
       COALESCE((SELECT json_agg(json_build_object('id', p.id, 'name', p.name, 'serviceIds',
                   COALESCE((SELECT json_agg(s.id ORDER BY s.id) FROM professional_service ps
                             JOIN service s ON s.id = ps.service_id AND s.active
                             WHERE ps.professional_id = p.id), '[]'::json)) ORDER BY p.name, p.id)
                 FROM professional p WHERE p.business_id = b.id AND p.active), '[]'::json) AS professionals
     FROM business b WHERE b.slug = $1`, [slug])
  if (!row) throw businessNotFound()
  return row
}

async function bookingContext(db: Db, slug: string, serviceId: number, professionalId: number) {
  const [c] = await db.query<{
    businessId: number; timezone: string; professional: string | null; duration: number | null; performs: boolean
  }>(
    `SELECT b.id::int AS "businessId", b.timezone, p.name AS professional, s.duration_min AS duration,
       EXISTS (SELECT 1 FROM professional_service ps
               WHERE ps.professional_id = p.id AND ps.service_id = s.id) AS performs
     FROM business b
     LEFT JOIN professional p ON p.id = $2 AND p.business_id = b.id AND p.active
     LEFT JOIN service s ON s.id = $3 AND s.business_id = b.id AND s.active
     WHERE b.slug = $1`, [slug, professionalId, serviceId])
  if (!c) throw businessNotFound()
  if (c.professional === null) throw notFound('Profissional não encontrado')
  if (c.duration === null) throw notFound('Serviço não encontrado')
  if (!c.performs) throw badRequest('Este profissional não realiza este serviço')
  return { businessId: c.businessId, timezone: c.timezone, duration: c.duration }
}

export async function availability(db: Db, slug: string, params: URLSearchParams) {
  const serviceId = parseId(params.get('serviceId'))
  const professionalId = parseId(params.get('professionalId'))
  const date = parseDate(params.get('date'))
  if (!serviceId || !professionalId || !date) throw badRequest('Informe serviceId, professionalId e date (AAAA-MM-DD)')
  const c = await bookingContext(db, slug, serviceId, professionalId)
  return { date, slots: await freeSlots(db, { ...c, professionalId, date }) }
}

export async function book(db: Db, slug: string, body: Body) {
  const v = new Validator(body)
  const serviceId = v.parsed('serviceId', parseId, 'Escolha o serviço')
  const professionalId = v.parsed('professionalId', parseId, 'Escolha o profissional')
  const date = v.parsed('date', parseDate, 'Escolha o dia')
  const time = v.parsed('time', parseTime, 'Escolha o horário')
  const name = v.text('customerName', { required: 'Informe seu nome', max: 100, size: 'Nome muito longo' })
  const phone = v.text('customerPhone', { required: 'Informe seu telefone', max: 20, size: 'Telefone inválido' })
  v.pattern('customerPhone', phone, /^[0-9+()\-\s]{8,20}$/, 'Telefone inválido')
  const email = v.email('customerEmail')
  v.check()

  const c = await bookingContext(db, slug, serviceId, professionalId)
  if (!(await freeSlots(db, { ...c, professionalId, date })).includes(time)) throw slotTaken()

  const token = newToken()
  try {
    const [row] = await db.query<Appointment>(
      `WITH a AS (
         INSERT INTO appointment (business_id, professional_id, service_id, customer_name, customer_phone,
                                  customer_email, starts_at, ends_at, manage_token)
         SELECT $1, $2, $3, $4, $5, $6, t.starts, t.starts + make_interval(mins => $9::int), $10
         FROM (SELECT ($7::date + $8::time) AT TIME ZONE $11::text AS starts) t
         RETURNING *)
       SELECT ${APPOINTMENT} FROM a ${JOINS}`,
      [c.businessId, professionalId, serviceId, name, phone, email, date, time, c.duration, await hashToken(token), c.timezone])
    return { ...row, manageToken: token }
  } catch (e) {
    // Duas pessoas pegaram o mesmo horário ao mesmo tempo: o banco (EXCLUDE) barra a segunda.
    if (isOverlap(e)) throw slotTaken()
    throw e
  }
}

export async function getByToken(db: Db, token: string) {
  const [row] = await db.query<Appointment>(
    `SELECT ${APPOINTMENT} FROM appointment a ${JOINS} WHERE a.manage_token = $1`, [await hashToken(token)])
  if (!row) throw appointmentNotFound()
  return { ...row, manageToken: token }
}

function ensureCanChange(a: Appointment) {
  if (a.status === 'CANCELLED') throw conflict('Este agendamento já foi cancelado')
  if (Date.parse(String(a.startsAt)) <= Date.now()) {
    throw conflict('Este agendamento já passou e não pode ser alterado')
  }
}

export async function cancelByToken(db: Db, token: string) {
  const appointment = await getByToken(db, token)
  ensureCanChange(appointment)
  await cancel(db, appointment.id)
  return { ...appointment, status: 'CANCELLED' }
}

export async function reschedule(db: Db, token: string, body: Body) {
  const v = new Validator(body)
  const date = v.parsed('date', parseDate, 'Escolha o dia')
  const time = v.parsed('time', parseTime, 'Escolha o horário')
  v.check()

  const appointment = await getByToken(db, token)
  ensureCanChange(appointment)
  const [c] = await db.query<{ timezone: string; duration: number; available: boolean }>(
    `SELECT b.timezone, s.duration_min AS duration, (s.active AND p.active) AS available
     FROM appointment a ${JOINS} WHERE a.id = $1`, [appointment.id])
  if (!c.available) {
    throw conflict('Este serviço ou profissional não está mais disponível. Entre em contato com o negócio')
  }
  const { professionalId, id } = appointment
  const free = await freeSlots(db, { professionalId, duration: c.duration, timezone: c.timezone, date, excludeId: id })
  if (!free.includes(time)) throw slotTaken()

  try {
    // novo horário: o lembrete precisa ser enviado de novo
    const rows = await db.query(
      `UPDATE appointment SET starts_at = t.starts, ends_at = t.starts + make_interval(mins => $4::int), reminder_sent_at = NULL
       FROM (SELECT ($2::date + $3::time) AT TIME ZONE $5::text AS starts) t
       WHERE id = $1 AND status = 'CONFIRMED' RETURNING id`, [id, date, time, c.duration, c.timezone])
    if (!rows.length) throw conflict('Este agendamento já foi cancelado')
  } catch (e) {
    if (isOverlap(e)) throw slotTaken()
    throw e
  }
  return getByToken(db, token)
}

// ------------------------------------------------------------------ dono

async function cancel(db: Db, id: number) {
  const rows = await db.query(
    `UPDATE appointment SET status = 'CANCELLED' WHERE id = $1 AND status = 'CONFIRMED' RETURNING id`, [id])
  if (!rows.length) throw conflict('Este agendamento já foi cancelado')
}

/** Agendamentos de um dia (padrão: hoje, no fuso do negócio), com filtro opcional por profissional. */
export async function listForOwner(db: Db, businessId: number, params: URLSearchParams) {
  const date = params.has('date') ? parseDate(params.get('date')) : null
  const professionalId = params.has('professionalId') ? parseId(params.get('professionalId')) : null
  if ((params.has('date') && !date) || (params.has('professionalId') && !professionalId)) {
    throw badRequest('Filtro inválido (date no formato AAAA-MM-DD)')
  }
  return db.query<Appointment>(
    `SELECT ${APPOINTMENT} FROM appointment a ${JOINS}
     CROSS JOIN LATERAL (SELECT COALESCE($2::date, (now() AT TIME ZONE b.timezone)::date) AS day) d
     WHERE a.business_id = $1
       AND a.starts_at >= d.day::timestamp AT TIME ZONE b.timezone
       AND a.starts_at < (d.day + 1)::timestamp AT TIME ZONE b.timezone
       AND ($3::bigint IS NULL OR a.professional_id = $3::bigint)
     ORDER BY a.starts_at, a.id`, [businessId, date, professionalId])
}

export async function cancelForOwner(db: Db, businessId: number, id: number) {
  const [appointment] = await db.query<Appointment>(
    `SELECT ${APPOINTMENT} FROM appointment a ${JOINS} WHERE a.id = $1 AND a.business_id = $2`, [id, businessId])
  if (!appointment) throw appointmentNotFound()
  await cancel(db, id)
  return { ...appointment, status: 'CANCELLED' }
}
