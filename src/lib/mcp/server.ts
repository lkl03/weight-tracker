import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { authSecret, nowSeconds, verifyBearer } from './oauth'
import { registerWeightTools } from './tools'

/**
 * El servidor MCP de Weight Tracker, sin estado: cada pedido arma un servidor y
 * un transporte nuevos (Streamable HTTP con respuestas JSON). Así corre en una
 * función de Vercel sin sesiones en memoria.
 */

const INSTRUCTIONS =
  'Peso corporal diario de Luca (Weight Tracker), en kg. Fechas YYYY-MM-DD, hora de Buenos Aires. ' +
  'Los registros "auto-filled" NO son pesadas: a las 23:00 la app copia el último peso si ese día no hubo registro. ' +
  'Con los ayunos el peso de un día varía hasta 3 kg: para hablar de tendencia usá los promedios de 7 días, no un día suelto. ' +
  'Entrenamiento y comida están en otro conector (Gym Tracker). Antes de borrar algo, confirmalo con Luca.'

export function resourceUrl(request: Request): string {
  return `${new URL(request.url).origin}/api/mcp`
}

export function unauthorized(request: Request): Response {
  const origin = new URL(request.url).origin
  return Response.json(
    { error: 'unauthorized', error_description: 'Falta un token válido' },
    {
      status: 401,
      headers: {
        'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/api/mcp"`,
      },
    }
  )
}

export async function handleMcp(request: Request): Promise<Response> {
  const authorized = verifyBearer(request.headers.get('authorization'), {
    secret: authSecret() ?? undefined,
    staticToken: process.env.MCP_TOKEN,
    resource: resourceUrl(request),
    nowSec: nowSeconds(),
  })
  if (!authorized) return unauthorized(request)

  const server = new McpServer(
    { name: 'weight-tracker', version: '1.0.0' },
    { instructions: INSTRUCTIONS }
  )
  registerWeightTools(server)
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  })
  await server.connect(transport)
  try {
    return await transport.handleRequest(request)
  } finally {
    // La respuesta ya está armada (JSON): se puede cerrar.
    void server.close()
  }
}
