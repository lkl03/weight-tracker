import { MCP_SCOPE } from './oauth'

/** Metadatos de descubrimiento (RFC 9728 y RFC 8414) para claude.ai. */

const CORS = { 'Access-Control-Allow-Origin': '*' }

export function protectedResourceMetadata(request: Request): Response {
  const origin = new URL(request.url).origin
  return Response.json(
    {
      resource: `${origin}/api/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ['header'],
      scopes_supported: [MCP_SCOPE],
      resource_name: 'Weight Tracker (peso de Luca)',
    },
    { headers: CORS }
  )
}

export function authorizationServerMetadata(request: Request): Response {
  const origin = new URL(request.url).origin
  return Response.json(
    {
      issuer: origin,
      authorization_endpoint: `${origin}/api/oauth/authorize`,
      token_endpoint: `${origin}/api/oauth/token`,
      registration_endpoint: `${origin}/api/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      scopes_supported: [MCP_SCOPE],
    },
    { headers: CORS }
  )
}
