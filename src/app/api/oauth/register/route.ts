import { authSecret, nowSeconds, registerClient } from '@/lib/mcp/oauth'

export const dynamic = 'force-dynamic'

/** Registro dinámico de clientes (RFC 7591). No guarda nada: el client_id va firmado. */
export async function POST(request: Request): Promise<Response> {
  const secret = authSecret()
  if (!secret) return Response.json({ error: 'server_error', error_description: 'MCP_AUTH_SECRET no está configurada' }, { status: 503 })

  let body: Record<string, unknown>
  try {
    body = (await request.json()) as Record<string, unknown>
  } catch {
    return Response.json({ error: 'invalid_client_metadata', error_description: 'JSON inválido' }, { status: 400 })
  }
  const result = registerClient(secret, body, nowSeconds())
  if (!result.ok) return Response.json({ error: result.error, error_description: result.description }, { status: 400 })

  return Response.json(
    {
      client_id: result.clientId,
      ...(result.clientSecret && { client_secret: result.clientSecret, client_secret_expires_at: 0 }),
      client_id_issued_at: nowSeconds(),
      client_name: result.name,
      redirect_uris: result.redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: result.authMethod,
    },
    { status: 201 }
  )
}
