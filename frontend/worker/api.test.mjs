// Testa a API contra um PostgreSQL real: a regra "sem sobreposição" depende da constraint EXCLUDE.
// Uso: TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres npm run test:api
// Cria e apaga um banco temporário. O driver do Neon fala HTTP, então um servidorzinho local traduz para o pg.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import http from 'node:http'
import { after, before, beforeEach, test } from 'node:test'
import { neonConfig } from '@neondatabase/serverless'
import pg from 'pg'
import worker from './index.ts'

const ADMIN_URL = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres'
const DB_NAME = `agendaki_test_${Date.now()}`
const env = { DATABASE_URL: 'postgresql://u:p@teste.neon.tech/db', JWT_SECRET: 'segredo-de-teste-com-mais-de-32-bytes!!' }
const migrations = new URL('../../backend/src/main/resources/db/migration/', import.meta.url)
let admin, pool, proxy

before(async () => {
  admin = new pg.Client(ADMIN_URL)
  await admin.connect()
  await admin.query(`CREATE DATABASE ${DB_NAME}`)
  const url = new URL(ADMIN_URL)
  url.pathname = `/${DB_NAME}`
  pool = new pg.Pool({ connectionString: url.href })
  for (const file of readdirSync(migrations).sort()) await pool.query(readFileSync(new URL(file, migrations), 'utf8'))

  const types = { getTypeParser: () => v => v }
  const run = async (client, q) => {
    const r = await client.query({ text: q.query, values: q.params, rowMode: 'array', types })
    return { command: r.command, rowCount: r.rowCount, rows: r.rows, fields: r.fields }
  }
  proxy = http.createServer(async (req, res) => {
    let text = ''
    for await (const chunk of req) text += chunk
    const body = JSON.parse(text)
    const client = await pool.connect()
    try {
      let out
      if (body.queries) {
        await client.query('BEGIN')
        out = { results: [] }
        for (const q of body.queries) out.results.push(await run(client, q))
        await client.query('COMMIT')
      } else out = await run(client, body)
      res.end(JSON.stringify(out))
    } catch (e) {
      if (body.queries) await client.query('ROLLBACK')
      res.statusCode = 400
      res.end(JSON.stringify({ message: e.message, code: e.code, constraint: e.constraint }))
    } finally { client.release() }
  })
  await new Promise(done => proxy.listen(0, done))
  neonConfig.fetchEndpoint = `http://localhost:${proxy.address().port}/sql`
})

after(async () => {
  proxy?.close()
  await pool?.end()
  await admin?.query(`DROP DATABASE IF EXISTS ${DB_NAME}`)
  await admin?.end()
})

async function api(method, path, { body, token, status = 200 } = {}) {
  const res = await worker.fetch(new Request(`https://app.test/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  }), env)
  const text = await res.text()
  assert.equal(res.status, status, `${method} ${path} → ${res.status} ${text}`)
  return text ? JSON.parse(text) : null
}

const day = offset => new Date(Date.now() - 3 * 3600e3 + offset * 86400e3).toISOString().slice(0, 10)
/** Próxima segunda-feira, a partir de depois de amanhã, no fuso de São Paulo. */
function nextMonday() {
  for (let i = 2; ; i++) if (new Date(`${day(i)}T00:00:00Z`).getUTCDay() === 1) return day(i)
}

let slug, token, serviceId, professionalId, monday, count = 0
const newAccount = () => {
  const s = `teste-${++count}`
  return { businessName: 'Barbearia Teste', slug: s, email: `${s}@teste.com`, password: 'senha12345' }
}
const slots = async () => (await api('GET',
  `/public/businesses/${slug}/availability?serviceId=${serviceId}&professionalId=${professionalId}&date=${monday}`)).slots
const booking = (time, extra) => ({
  serviceId, professionalId, date: monday, time, customerName: 'Maria', customerPhone: '(31) 99999-0000', ...extra })
const book = (time, status = 201, extra) =>
  api('POST', `/public/businesses/${slug}/appointments`, { body: booking(time, extra), status })

beforeEach(async () => {
  monday = nextMonday()
  const session = await api('POST', '/auth/register', { body: newAccount(), status: 201 });
  ({ slug, token } = session)
  serviceId = (await api('POST', '/services', { token, status: 201, body: { name: 'Corte', durationMin: 60, priceCents: 4000 } })).id
  professionalId = (await api('POST', '/professionals', { token, status: 201, body: { name: 'Zé', serviceIds: [serviceId] } })).id
  await api('PUT', `/professionals/${professionalId}/working-hours`,
    { token, body: [{ weekday: 1, startTime: '09:00', endTime: '12:00' }] })
})

test('catálogo público lista só o que está ativo', async () => {
  assert.deepEqual(await api('GET', `/public/businesses/${slug}`), {
    businessName: 'Barbearia Teste', slug, timezone: 'America/Sao_Paulo',
    services: [{ id: serviceId, name: 'Corte', durationMin: 60, priceCents: 4000 }],
    professionals: [{ id: professionalId, name: 'Zé', serviceIds: [serviceId] }],
  })
  await api('DELETE', `/services/${serviceId}`, { token, status: 204 })
  const c = await api('GET', `/public/businesses/${slug}`)
  assert.deepEqual([c.services, c.professionals[0].serviceIds], [[], []])
  await api('GET', '/public/businesses/nao-existe', { status: 404 })
})

test('horários respeitam janela, duração, passado e limite de dias', async () => {
  assert.deepEqual(await slots(), ['09:00', '09:15', '09:30', '09:45', '10:00', '10:15', '10:30', '10:45', '11:00'])
  await api('PUT', `/professionals/${professionalId}/working-hours`, {
    token, body: [0, 1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, startTime: '00:00', endTime: '23:59' })) })
  for (const [offset, open] of [[-1, false], [1, true], [60, true], [61, false]]) {
    monday = day(offset)
    assert.equal((await slots()).length > 0, open, `dia ${offset}`)
  }
})

test('agendar, remarcar e cancelar pelo link do cliente', async () => {
  const booked = await book('10:00')
  assert.equal(booked.manageToken.length, 32)
  assert.deepEqual([booked.date, booked.startTime, booked.endTime, booked.startsAt, booked.status],
    [monday, '10:00', '11:00', `${monday}T13:00:00Z`, 'CONFIRMED'])
  assert.deepEqual(await slots(), ['09:00', '11:00'])

  const [row] = (await pool.query('SELECT manage_token FROM appointment WHERE id = $1', [booked.id])).rows
  assert.match(row.manage_token, /^[0-9a-f]{64}$/) // o banco só tem o hash
  await api('GET', `/public/appointments/${row.manage_token}`, { status: 404 }) // e o hash não serve de link

  const [seen, ...rest] = await api('GET', `/appointments?date=${monday}`, { token })
  assert.deepEqual([seen.id, seen.startTime, rest.length, 'manageToken' in seen], [booked.id, '10:00', 0, false])

  const link = `/public/appointments/${booked.manageToken}`
  await api('POST', `${link}/reschedule`, { body: { date: monday, time: '10:15' } }) // sobrepõe o próprio horário
  await api('POST', `${link}/reschedule`, { body: { date: monday, time: '09:00:00' } })
  assert.equal((await api('GET', link)).startTime, '09:00')
  assert.equal((await slots()).includes('09:00'), false)
  assert.equal((await api('POST', `${link}/cancel`)).status, 'CANCELLED')
  assert.equal((await slots()).length, 9)
  await api('POST', `${link}/cancel`, { status: 409 })
  await api('POST', `${link}/reschedule`, { body: { date: monday, time: '09:00' }, status: 409 })
  await api('GET', '/public/appointments/token-errado', { status: 404 })
})

test('mesmo horário ou sobreposição dá 409, inclusive ao mesmo tempo', async () => {
  await book('09:00')
  await book('09:00', 409)
  await book('09:30', 409)
  const results = await Promise.allSettled(Array.from({ length: 8 }, () => book('11:00')))
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  for (const r of results) if (r.status === 'rejected') assert.match(r.reason.message, /→ 409/)
})

test('dono cancela e o horário volta a ficar livre', async () => {
  const { id } = await book('11:00')
  await api('POST', `/appointments/${id}/cancel`, { token })
  await api('POST', `/appointments/${id}/cancel`, { token, status: 409 })
  await book('11:00')
})

test('validações respondem erro em vez de agendar', async () => {
  await book('14:00', 409)
  await book('10:00', 409, { date: day(-1) })
  assert.deepEqual((await book('10:00', 400, { customerPhone: 'abc', customerEmail: 'x' })).fields,
    { customerPhone: 'Telefone inválido', customerEmail: 'E-mail inválido' })
  await book('25:00', 400)
  await book('10:00', 400, { date: '2027-02-30' })
  await book('10:00', 404, { serviceId: 999999 })
  await api('POST', '/auth/login', { body: '{quebrado', status: 400 })
  await api('POST', '/services', { token, body: { name: ' ', durationMin: 1, priceCents: -1 }, status: 400 })
  const hours = `/professionals/${professionalId}/working-hours`
  await api('PUT', hours, { token, body: [{ weekday: 1, startTime: '10:00', endTime: '09:00' }], status: 400 })
  await api('PUT', hours, { token, status: 400, body: [
    { weekday: 1, startTime: '09:00', endTime: '12:00' }, { weekday: 1, startTime: '11:00', endTime: '13:00' }] })
  assert.equal((await api('GET', hours, { token })).length, 1) // a grade antiga continua
})

test('conta: login, senha errada, repetidos e reservados', async () => {
  const account = newAccount()
  await api('POST', '/auth/register', { body: account, status: 201 })
  const ok = await api('POST', '/auth/login', { body: { email: ` ${account.email.toUpperCase()} `, password: account.password } })
  assert.equal(ok.slug, account.slug)
  await api('POST', '/auth/login', { body: { email: account.email, password: 'errada123' }, status: 401 })
  await api('POST', '/auth/login', { body: { email: 'ninguem@teste.com', password: 'errada123' }, status: 401 })
  await api('POST', '/auth/register', { body: account, status: 409 })
  await api('POST', '/auth/register', { body: { ...newAccount(), slug: 'painel' }, status: 409 })
  const [row] = (await pool.query('SELECT password_hash FROM business WHERE slug = $1', [account.slug])).rows
  assert.match(row.password_hash, /^\$2a\$10\$/)
})

test('serviços e profissionais: editar, desativar e reativar', async () => {
  const s = await api('PUT', `/services/${serviceId}`, { token, body: { name: 'Barba', durationMin: 30, priceCents: 0, active: false } })
  assert.deepEqual(s, { id: serviceId, name: 'Barba', durationMin: 30, priceCents: 0, active: false })
  const p = await api('PUT', `/professionals/${professionalId}`, { token, body: { name: 'João', serviceIds: [] } })
  assert.deepEqual(p, { id: professionalId, name: 'João', active: true, serviceIds: [],
    workingHours: [{ weekday: 1, startTime: '09:00', endTime: '12:00' }] })
  await api('PUT', `/professionals/${professionalId}`, { token, body: { name: 'João', serviceIds: [999999] }, status: 400 })
  await api('DELETE', `/professionals/${professionalId}`, { token, status: 204 })
  assert.equal((await api('GET', '/professionals', { token }))[0].active, false)
})

test('rotas do dono exigem login e isolam negócios', async () => {
  await api('GET', '/appointments', { status: 401 })
  await api('GET', '/services', { token: `${token.slice(0, -3)}abc`, status: 401 })
  const none = Buffer.from('{"alg":"none"}').toString('base64url')
  await api('GET', '/services', { token: `${none}.${token.split('.')[1]}.`, status: 401 })

  const { id } = await book('10:00')
  const other = (await api('POST', '/auth/register', { body: newAccount(), status: 201 })).token
  assert.deepEqual(await api('GET', `/appointments?date=${monday}`, { token: other }), [])
  await api('POST', `/appointments/${id}/cancel`, { token: other, status: 404 })
  await api('GET', `/services/${serviceId}`, { token: other, status: 404 })
  await api('PUT', `/professionals/${professionalId}`, { token: other, body: { name: 'X' }, status: 404 })
  await api('POST', '/professionals', { token: other, body: { name: 'X', serviceIds: [serviceId] }, status: 400 })
  await api('GET', '/qualquer-coisa', { status: 404 })
})
