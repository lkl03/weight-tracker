import { authSecret, checkAuthorize, issueCode, nowSeconds, safeEqual, type AuthorizeParams } from '@/lib/mcp/oauth'

export const dynamic = 'force-dynamic'

/**
 * Pantalla de autorización del conector: pide la contraseña del dashboard
 * (`APP_PASSWORD`). Con la contraseña correcta, vuelve a claude.ai con un
 * código de un solo uso (firmado, 5 minutos, atado al PKCE del cliente).
 */

const FIELDS = ['client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'scope', 'resource'] as const

function esc(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
}

function page(body: string, status = 200): Response {
  const html = `<!doctype html><html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Conectar Weight Tracker</title>
<style>
body{font-family:system-ui,sans-serif;background:#0b0b0c;color:#eee;display:grid;place-items:center;min-height:100vh;margin:0}
main{max-width:360px;width:100%;padding:28px;border:1px solid #2a2a2e;border-radius:14px;background:#141416}
h1{font-size:18px;margin:0 0 6px}p{color:#aaa;font-size:14px;line-height:1.45}
input{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:8px;border:1px solid #333;background:#0b0b0c;color:#eee;font-size:15px}
button{margin-top:12px;width:100%;padding:10px;border:0;border-radius:8px;background:#e8e8e8;color:#111;font-weight:600;font-size:15px;cursor:pointer}
.err{color:#ff8a8a}
</style></head><body><main>${body}</main></body></html>`
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      // form-action también frena la redirección que sigue al POST: sin los
      // destinos de isAllowedRedirect, Chrome bloquea la vuelta a claude.ai.
      'Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://claude.ai https://claude.com http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'",
    },
  })
}

function readParams(get: (k: string) => string | null): Record<(typeof FIELDS)[number], string> {
  const out = {} as Record<(typeof FIELDS)[number], string>
  for (const f of FIELDS) out[f] = get(f) ?? ''
  return out
}

function toAuthorize(p: Record<(typeof FIELDS)[number], string>, request: Request): AuthorizeParams {
  return {
    clientId: p.client_id,
    redirectUri: p.redirect_uri,
    codeChallenge: p.code_challenge,
    codeChallengeMethod: p.code_challenge_method,
    // Hay un solo recurso: el token siempre es para este /api/mcp.
    resource: `${new URL(request.url).origin}/api/mcp`,
  }
}

function redirectWith(redirectUri: string, params: Record<string, string>): Response {
  const url = new URL(redirectUri)
  for (const [k, v] of Object.entries(params)) if (v) url.searchParams.set(k, v)
  return new Response(null, { status: 302, headers: { Location: url.toString(), 'Cache-Control': 'no-store' } })
}

function form(p: Record<(typeof FIELDS)[number], string>, error = ''): Response {
  const hidden = FIELDS.map((f) => `<input type="hidden" name="${f}" value="${esc(p[f])}">`).join('')
  return page(
    `<h1>Conectar Weight Tracker</h1>
<p>Claude pide acceso para leer y cargar tus pesadas. Poné la contraseña de Weight Tracker para permitirlo.</p>
${error ? `<p class="err">${esc(error)}</p>` : ''}
<form method="post">${hidden}
<input type="password" name="password" autocomplete="current-password" placeholder="Contraseña" autofocus required>
<button type="submit">Permitir</button></form>`,
    error ? 401 : 200
  )
}

function precheck(p: Record<(typeof FIELDS)[number], string>, request: Request): Response | null {
  const secret = authSecret()
  if (!secret || !process.env.APP_PASSWORD) {
    return page('<h1>Conector no configurado</h1><p>Faltan MCP_AUTH_SECRET o APP_PASSWORD en el servidor.</p>', 503)
  }
  const check = checkAuthorize(secret, toAuthorize(p, request))
  if (check.ok) return null
  if (check.canRedirect) {
    return redirectWith(p.redirect_uri, { error: 'invalid_request', error_description: check.error, state: p.state })
  }
  return page(`<h1>Pedido inválido</h1><p class="err">${esc(check.error)}</p>`, 400)
}

export async function GET(request: Request): Promise<Response> {
  const url = new URL(request.url)
  const p = readParams((k) => url.searchParams.get(k))
  if (url.searchParams.get('response_type') !== 'code') {
    return page('<h1>Pedido inválido</h1><p class="err">response_type debe ser code.</p>', 400)
  }
  return precheck(p, request) ?? form(p)
}

export async function POST(request: Request): Promise<Response> {
  const data = await request.formData()
  const get = (k: string) => {
    const v = data.get(k)
    return typeof v === 'string' ? v : null
  }
  const p = readParams(get)
  const problem = precheck(p, request)
  if (problem) return problem

  const password = get('password') ?? ''
  if (!safeEqual(password, process.env.APP_PASSWORD!)) {
    // Frena un poco los intentos a ciegas.
    await new Promise((r) => setTimeout(r, 1000))
    return form(p, 'Contraseña incorrecta.')
  }

  const code = issueCode(authSecret()!, toAuthorize(p, request), nowSeconds())
  return redirectWith(p.redirect_uri, { code, state: p.state })
}
