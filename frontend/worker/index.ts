import * as appointments from './appointments.ts'
import { requireBusiness } from './crypto.ts'
import { connect, type Db } from './db.ts'
import { ApiException, notFound, readBody, readJson } from './http.ts'
import * as owner from './owner.ts'

/** Segredos do Worker (Cloudflare → Settings → Variables and Secrets). */
export interface Env { DATABASE_URL?: string; JWT_SECRET?: string }

interface Context { db: Db; env: Env; request: Request; url: URL; params: string[] }
type Handler = (c: Context) => Promise<unknown>
type Route = [method: string, path: RegExp, handler: Handler, status?: number]

/** Rota do dono: exige login e recebe o id do negócio. */
const auth = (handler: (c: Context, businessId: number) => Promise<unknown>): Handler =>
  async c => handler(c, await requireBusiness(c.request, c.env.JWT_SECRET))
const id = (c: Context) => Number(c.params[0])

const routes: Route[] = [
  ['POST', /^\/auth\/register$/, async c => owner.register(c.db, await readBody(c.request), c.env.JWT_SECRET), 201],
  ['POST', /^\/auth\/login$/, async c => owner.login(c.db, await readBody(c.request), c.env.JWT_SECRET)],

  ['GET', /^\/public\/businesses\/([^/]+)$/, c => appointments.catalog(c.db, c.params[0])],
  ['GET', /^\/public\/businesses\/([^/]+)\/availability$/, c => appointments.availability(c.db, c.params[0], c.url.searchParams)],
  ['POST', /^\/public\/businesses\/([^/]+)\/appointments$/,
    async c => appointments.book(c.db, c.params[0], await readBody(c.request)), 201],
  ['GET', /^\/public\/appointments\/([^/]+)$/, c => appointments.getByToken(c.db, c.params[0])],
  ['POST', /^\/public\/appointments\/([^/]+)\/cancel$/, c => appointments.cancelByToken(c.db, c.params[0])],
  ['POST', /^\/public\/appointments\/([^/]+)\/reschedule$/,
    async c => appointments.reschedule(c.db, c.params[0], await readBody(c.request))],

  ['GET', /^\/services$/, auth((c, b) => owner.listServices(c.db, b))],
  ['POST', /^\/services$/, auth(async (c, b) => owner.createService(c.db, b, await readBody(c.request))), 201],
  ['GET', /^\/services\/(\d{1,15})$/, auth((c, b) => owner.getService(c.db, b, id(c)))],
  ['PUT', /^\/services\/(\d{1,15})$/, auth(async (c, b) => owner.updateService(c.db, b, id(c), await readBody(c.request)))],
  ['DELETE', /^\/services\/(\d{1,15})$/, auth((c, b) => owner.deactivateService(c.db, b, id(c))), 204],

  ['GET', /^\/professionals$/, auth((c, b) => owner.listProfessionals(c.db, b))],
  ['POST', /^\/professionals$/, auth(async (c, b) => owner.createProfessional(c.db, b, await readBody(c.request))), 201],
  ['GET', /^\/professionals\/(\d{1,15})$/, auth((c, b) => owner.getProfessional(c.db, b, id(c)))],
  ['PUT', /^\/professionals\/(\d{1,15})$/, auth(async (c, b) => owner.updateProfessional(c.db, b, id(c), await readBody(c.request)))],
  ['DELETE', /^\/professionals\/(\d{1,15})$/, auth((c, b) => owner.deactivateProfessional(c.db, b, id(c))), 204],
  ['GET', /^\/professionals\/(\d{1,15})\/working-hours$/, auth((c, b) => owner.getWorkingHours(c.db, b, id(c)))],
  ['PUT', /^\/professionals\/(\d{1,15})\/working-hours$/,
    auth(async (c, b) => owner.replaceWorkingHours(c.db, b, id(c), await readJson(c.request)))],

  ['GET', /^\/appointments$/, auth((c, b) => appointments.listForOwner(c.db, b, c.url.searchParams))],
  ['POST', /^\/appointments\/(\d{1,15})\/cancel$/, auth((c, b) => appointments.cancelForOwner(c.db, b, id(c)))],
]

const decode = (text: string) => {
  try { return decodeURIComponent(text) } catch { throw notFound('Não encontrado') }
}

/** Só recebe /api/*: o resto é servido direto dos arquivos do build. */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const headers = { 'Cache-Control': 'no-store' }
    try {
      const url = new URL(request.url)
      const path = url.pathname.replace(/^\/api/, '')
      for (const [method, pattern, handler, status = 200] of routes) {
        const match = method === request.method ? pattern.exec(path) : null
        if (!match) continue
        const params = match.slice(1).map(decode)
        const result = await handler({ db: connect(env.DATABASE_URL), env, request, url, params })
        return status === 204 ? new Response(null, { status, headers }) : Response.json(result, { status, headers })
      }
      throw notFound('Não encontrado')
    } catch (e) {
      if (e instanceof ApiException) {
        return Response.json({ message: e.message, fields: e.fields }, { status: e.status, headers })
      }
      console.error(e)
      return Response.json({ message: 'Algo deu errado. Tente de novo em instantes.', fields: {} }, { status: 500, headers })
    }
  },
}
