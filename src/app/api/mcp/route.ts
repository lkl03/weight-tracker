import { handleMcp } from '@/lib/mcp/server'

// Lee y escribe en Firestore en cada pedido: nunca se cachea.
export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'
export const maxDuration = 60

export async function POST(request: Request): Promise<Response> {
  return handleMcp(request)
}

export async function GET(request: Request): Promise<Response> {
  return handleMcp(request)
}

export async function DELETE(request: Request): Promise<Response> {
  return handleMcp(request)
}
