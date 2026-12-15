import { authorizationServerMetadata } from '@/lib/mcp/metadata'

export const dynamic = 'force-dynamic'

export function GET(request: Request): Response {
  return authorizationServerMetadata(request)
}
