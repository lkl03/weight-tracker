import { authSecret, exchangeToken, nowSeconds } from '@/lib/mcp/oauth'

export const dynamic = 'force-dynamic'

const NO_STORE = { 'Cache-Control': 'no-store' }

/** Cambia el código (con PKCE) o el refresh token por tokens nuevos. */
export async function POST(request: Request): Promise<Response> {
  const secret = authSecret()
  if (!secret) return Response.json({ error: 'server_error' }, { status: 503, headers: NO_STORE })

  const form: Record<string, string | undefined> = {}
  const type = request.headers.get('content-type') ?? ''
  if (type.includes('application/json')) {
    const json = (await request.json().catch(() => ({}))) as Record<string, unknown>
    for (const [k, v] of Object.entries(json)) if (typeof v === 'string') form[k] = v
  } else {
    const params = new URLSearchParams(await request.text())
    params.forEach((v, k) => (form[k] = v))
  }

  // client_secret_basic: "Basic base64(client_id:client_secret)".
  let clientSecret = form.client_secret ?? null
  const basic = request.headers.get('authorization')?.match(/^Basic\s+(.+)$/i)
  if (basic) {
    const decoded = Buffer.from(basic[1], 'base64').toString('utf8')
    const sep = decoded.indexOf(':')
    if (sep > 0) {
      form.client_id ??= decodeURIComponent(decoded.slice(0, sep))
      clientSecret = decodeURIComponent(decoded.slice(sep + 1))
    }
  }

  const result = exchangeToken(secret, form, clientSecret, nowSeconds())
  if (!result.ok) {
    return Response.json(
      { error: result.error, error_description: result.description },
      { status: result.error === 'invalid_client' ? 401 : 400, headers: NO_STORE }
    )
  }
  return Response.json(result.body, { headers: NO_STORE })
}
