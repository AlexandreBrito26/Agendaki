import { unauthorized } from './http.ts'

const encoder = new TextEncoder()
const EXPIRATION_SECONDS = 120 * 60

const toBase64Url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const fromBase64Url = (text: string) =>
  Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))

function hmacKey(secret: string | undefined) {
  if (!secret || encoder.encode(secret).length < 32) throw new Error('JWT_SECRET precisa ter pelo menos 32 bytes')
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
}

/** JWT HS256 cujo subject é o id do negócio. */
export async function signJwt(businessId: number, secret: string | undefined) {
  const now = Math.floor(Date.now() / 1000)
  const part = (o: object) => toBase64Url(encoder.encode(JSON.stringify(o)))
  const data = `${part({ alg: 'HS256' })}.${part({ sub: String(businessId), iat: now, exp: now + EXPIRATION_SECONDS })}`
  const signature = await crypto.subtle.sign('HMAC', await hmacKey(secret), encoder.encode(data))
  return `${data}.${toBase64Url(new Uint8Array(signature))}`
}

/** Id do negócio logado; 401 se o token faltar, for inválido ou tiver expirado. */
export async function requireBusiness(request: Request, secret: string | undefined): Promise<number> {
  const key = await hmacKey(secret)
  const expired = unauthorized('Sessão expirada. Entre novamente.')
  const [header, payload, signature, extra] =
    (request.headers.get('Authorization') ?? '').replace(/^Bearer /, '').trim().split('.')
  if (!header || !payload || !signature || extra !== undefined) throw expired
  try {
    const valid = await crypto.subtle.verify('HMAC', key, fromBase64Url(signature), encoder.encode(`${header}.${payload}`))
    if (!valid) throw expired
    const claims = JSON.parse(new TextDecoder().decode(fromBase64Url(payload))) as { sub?: string; exp?: number }
    const id = Number(claims.sub)
    if (!Number.isSafeInteger(id) || id <= 0 || !claims.exp || claims.exp <= Date.now() / 1000) throw expired
    return id
  } catch {
    throw expired
  }
}

/** Token do link do cliente: 24 bytes aleatórios (32 caracteres). */
export const newToken = () => toBase64Url(crypto.getRandomValues(new Uint8Array(24)))

/** O banco guarda só este hash: quem vir a tabela não consegue abrir nem cancelar agendamentos. */
export async function hashToken(token: string) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(token)))
  return Array.from(digest, b => b.toString(16).padStart(2, '0')).join('')
}
