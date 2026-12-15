import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

/**
 * OAuth 2.1 mínimo para el conector MCP, sin base de datos.
 *
 * claude.ai ("Add custom connector") descubre el servidor de autorización,
 * se registra solo (DCR), manda a Luca a una pantalla donde pone la contraseña
 * del dashboard (`APP_PASSWORD`) y cambia el código por un token con PKCE.
 *
 * Todo lo que en un servidor OAuth normal va a una tabla (clientes, códigos,
 * tokens) acá es un objeto firmado con HMAC-SHA256 usando `MCP_AUTH_SECRET`:
 * el servidor no guarda nada y verifica la firma. La contracara es que no se
 * puede revocar un token suelto: **rotar `MCP_AUTH_SECRET` revoca todo** (y
 * claude.ai pide volver a conectar). Para un solo usuario alcanza.
 *
 * Las funciones son puras (reciben secreto y hora) para poder probarlas.
 */

export const MCP_SCOPE = 'weight'
export const ACCESS_TTL_SEC = 60 * 60 // 1 hora
export const REFRESH_TTL_SEC = 60 * 60 * 24 * 90 // 90 días
export const CODE_TTL_SEC = 5 * 60 // 5 minutos

export type ClientAuthMethod = 'none' | 'client_secret_post' | 'client_secret_basic'

interface ClientPayload {
  t: 'client'
  ru: string[]
  am: ClientAuthMethod
  n: string
  iat: number
}

interface CodePayload {
  t: 'code'
  cid: string
  ru: string
  cc: string
  aud: string
  exp: number
}

interface TokenPayload {
  t: 'access' | 'refresh'
  cid: string
  aud: string
  exp: number
}

type Payload = ClientPayload | CodePayload | TokenPayload

// ─── Firma ────────────────────────────────────────────────────────────────────

function mac(secret: string, data: string): string {
  return createHmac('sha256', secret).update(data).digest('base64url')
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

function sign(secret: string, payload: Payload): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${body}.${mac(secret, body)}`
}

function verify<T extends Payload>(secret: string, token: string, type: T['t']): T | null {
  const [body, signature, extra] = token.split('.')
  if (!body || !signature || extra !== undefined) return null
  if (!safeEqual(signature, mac(secret, body))) return null
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Payload
    return payload.t === type ? (payload as T) : null
  } catch {
    return null
  }
}

// ─── Redirecciones permitidas ─────────────────────────────────────────────────

/**
 * Solo vuelve a claude.ai / claude.com o a la máquina local (MCP Inspector).
 * Aunque alguien registre un cliente, el código nunca sale para otro lado.
 */
export function isAllowedRedirect(uri: string): boolean {
  let url: URL
  try {
    url = new URL(uri)
  } catch {
    return false
  }
  if (url.hash) return false
  if (url.protocol === 'https:' && (url.hostname === 'claude.ai' || url.hostname === 'claude.com')) {
    return url.pathname === '/api/mcp/auth_callback'
  }
  if (url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')) {
    return true
  }
  return false
}

// ─── Registro de clientes (DCR) ───────────────────────────────────────────────

export type RegisterResult =
  | { ok: true; clientId: string; clientSecret: string | null; authMethod: ClientAuthMethod; redirectUris: string[]; name: string }
  | { ok: false; error: string; description: string }

export function registerClient(
  secret: string,
  body: { redirect_uris?: unknown; token_endpoint_auth_method?: unknown; client_name?: unknown },
  nowSec: number
): RegisterResult {
  const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris : []
  if (uris.length === 0 || uris.length > 5 || !uris.every((u) => typeof u === 'string')) {
    return { ok: false, error: 'invalid_redirect_uri', description: 'redirect_uris es obligatorio' }
  }
  const bad = (uris as string[]).find((u) => !isAllowedRedirect(u))
  if (bad) {
    return { ok: false, error: 'invalid_redirect_uri', description: `redirect_uri no permitida: ${bad}` }
  }
  const requested = body.token_endpoint_auth_method
  const authMethod: ClientAuthMethod =
    requested === 'client_secret_post' || requested === 'client_secret_basic' ? requested : 'none'
  const name = typeof body.client_name === 'string' ? body.client_name.slice(0, 80) : 'MCP client'

  const clientId = sign(secret, { t: 'client', ru: uris as string[], am: authMethod, n: name, iat: nowSec })
  return {
    ok: true,
    clientId,
    clientSecret: authMethod === 'none' ? null : clientSecretFor(secret, clientId),
    authMethod,
    redirectUris: uris as string[],
    name,
  }
}

function clientSecretFor(secret: string, clientId: string): string {
  return mac(secret, `client-secret:${clientId}`)
}

export function readClient(secret: string, clientId: string): ClientPayload | null {
  return verify<ClientPayload>(secret, clientId, 'client')
}

/** Si el cliente se registró con secreto, tiene que mandarlo y coincidir. */
export function checkClientSecret(
  secret: string,
  clientId: string,
  client: ClientPayload,
  given: string | null
): boolean {
  if (client.am === 'none') return true
  return given !== null && safeEqual(given, clientSecretFor(secret, clientId))
}

/** Id corto y estable del cliente, para atar códigos y tokens sin repetirlo entero. */
function clientRef(clientId: string): string {
  return createHash('sha256').update(clientId).digest('base64url').slice(0, 16)
}

// ─── Autorización ─────────────────────────────────────────────────────────────

export interface AuthorizeParams {
  clientId: string
  redirectUri: string
  codeChallenge: string
  codeChallengeMethod: string
  resource: string
}

export type AuthorizeCheck = { ok: true } | { ok: false; error: string; canRedirect: boolean }

/**
 * Valida el pedido de autorización. `canRedirect` dice si el error se puede
 * devolver a la redirect_uri (es del cliente y está permitida) o si hay que
 * mostrarlo en pantalla.
 */
export function checkAuthorize(secret: string, p: AuthorizeParams): AuthorizeCheck {
  const client = readClient(secret, p.clientId)
  if (!client) return { ok: false, error: 'client_id desconocido', canRedirect: false }
  if (!client.ru.includes(p.redirectUri) || !isAllowedRedirect(p.redirectUri)) {
    return { ok: false, error: 'redirect_uri no registrada', canRedirect: false }
  }
  if (p.codeChallengeMethod !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(p.codeChallenge)) {
    return { ok: false, error: 'Falta PKCE S256', canRedirect: true }
  }
  return { ok: true }
}

export function issueCode(secret: string, p: AuthorizeParams, nowSec: number): string {
  return sign(secret, {
    t: 'code',
    cid: clientRef(p.clientId),
    ru: p.redirectUri,
    cc: p.codeChallenge,
    aud: p.resource,
    exp: nowSec + CODE_TTL_SEC,
  })
}

// ─── Tokens ───────────────────────────────────────────────────────────────────

export interface TokenResponse {
  access_token: string
  token_type: 'Bearer'
  expires_in: number
  refresh_token: string
  scope: string
}

export type TokenResult =
  | { ok: true; body: TokenResponse }
  | { ok: false; error: 'invalid_grant' | 'invalid_request' | 'invalid_client' | 'unsupported_grant_type'; description: string }

function issueTokens(secret: string, cid: string, aud: string, nowSec: number): TokenResponse {
  return {
    access_token: sign(secret, { t: 'access', cid, aud, exp: nowSec + ACCESS_TTL_SEC }),
    token_type: 'Bearer',
    expires_in: ACCESS_TTL_SEC,
    refresh_token: sign(secret, { t: 'refresh', cid, aud, exp: nowSec + REFRESH_TTL_SEC }),
    scope: MCP_SCOPE,
  }
}

function pkceS256(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url')
}

export function exchangeToken(
  secret: string,
  form: Record<string, string | undefined>,
  clientSecretGiven: string | null,
  nowSec: number
): TokenResult {
  const clientId = form.client_id
  if (!clientId) return { ok: false, error: 'invalid_request', description: 'Falta client_id' }
  const client = readClient(secret, clientId)
  if (!client || !checkClientSecret(secret, clientId, client, clientSecretGiven)) {
    return { ok: false, error: 'invalid_client', description: 'Cliente inválido' }
  }
  const cid = clientRef(clientId)

  if (form.grant_type === 'authorization_code') {
    const code = form.code ? verify<CodePayload>(secret, form.code, 'code') : null
    if (!code || code.exp < nowSec || code.cid !== cid) {
      return { ok: false, error: 'invalid_grant', description: 'Código inválido o vencido' }
    }
    if (form.redirect_uri !== undefined && form.redirect_uri !== code.ru) {
      return { ok: false, error: 'invalid_grant', description: 'redirect_uri no coincide' }
    }
    const verifier = form.code_verifier
    if (!verifier || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !safeEqual(pkceS256(verifier), code.cc)) {
      return { ok: false, error: 'invalid_grant', description: 'PKCE no coincide' }
    }
    return { ok: true, body: issueTokens(secret, cid, code.aud, nowSec) }
  }

  if (form.grant_type === 'refresh_token') {
    const refresh = form.refresh_token ? verify<TokenPayload>(secret, form.refresh_token, 'refresh') : null
    if (!refresh || refresh.exp < nowSec || refresh.cid !== cid) {
      return { ok: false, error: 'invalid_grant', description: 'Refresh token inválido o vencido' }
    }
    return { ok: true, body: issueTokens(secret, cid, refresh.aud, nowSec) }
  }

  return { ok: false, error: 'unsupported_grant_type', description: 'Solo authorization_code y refresh_token' }
}

/**
 * ¿El bearer sirve para este recurso? Acepta un access token propio, o el
 * token fijo `MCP_TOKEN` (para clientes sin OAuth, como un script o Inspector).
 */
export function verifyBearer(
  authorization: string | null,
  opts: { secret: string | undefined; staticToken: string | undefined; resource: string; nowSec: number }
): boolean {
  const match = authorization?.match(/^Bearer\s+(\S+)$/i)
  if (!match) return false
  const token = match[1]
  if (opts.staticToken && opts.staticToken.length >= 32 && safeEqual(token, opts.staticToken)) return true
  if (!opts.secret) return false
  const payload = verify<TokenPayload>(opts.secret, token, 'access')
  return !!payload && payload.exp >= opts.nowSec && payload.aud === opts.resource
}

/** El secreto, o `null` si no está configurado (o es demasiado corto para servir). */
export function authSecret(): string | null {
  const secret = process.env.MCP_AUTH_SECRET
  return secret && secret.length >= 32 ? secret : null
}

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000)
}
