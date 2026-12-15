/**
 * Prueba end-to-end del conector MCP contra un servidor (local o preview).
 * Hace el OAuth completo como claude.ai, lista las herramientas, lee, escribe
 * registros de prueba y los borra.
 *
 *   MCP_AUTH_SECRET=... MCP_TOKEN=... npx next start -p 3471   (en otra terminal)
 *   MCP_TOKEN=... npx tsx scripts/mcp-e2e.ts http://localhost:3471
 *
 * Escribe SOLO en el 01 y 02/01/2000 y lo borra al final; antes verifica que
 * esas fechas estén vacías. Igual toca la base real: correrlo solo a propósito.
 * La contraseña sale de APP_PASSWORD (entorno o .env.local) y no se imprime.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import * as path from 'node:path'
import * as dotenv from 'dotenv'
import { createEntry } from '../src/lib/firestore'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

dotenv.config({ path: path.resolve(process.cwd(), '.env.local'), quiet: true })

const BASE = process.argv[2] ?? 'http://localhost:3123'
const REDIRECT = 'http://localhost:9999/callback'
let failures = 0

function check(name: string, cond: boolean, extra = '') {
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`)
  if (!cond) failures++
}

function text(result: unknown): string {
  const content = (result as { content?: { type: string; text?: string }[] }).content ?? []
  return content.map((c) => c.text ?? '').join('\n')
}

async function main() {
  // 1. Sin token: 401 con el puntero a los metadatos, no un redirect al login.
  const anon = await fetch(`${BASE}/api/mcp`, { method: 'POST', redirect: 'manual', body: '{}' })
  check('POST /api/mcp sin token → 401', anon.status === 401, `status ${anon.status}`)
  check('WWW-Authenticate con resource_metadata', /resource_metadata=/.test(anon.headers.get('www-authenticate') ?? ''))

  const dash = await fetch(`${BASE}/`, { redirect: 'manual' })
  check('el dashboard sigue protegido', dash.status === 307 || dash.status === 308, `status ${dash.status}`)

  // 2. Descubrimiento.
  const prm = await (await fetch(`${BASE}/.well-known/oauth-protected-resource/api/mcp`)).json()
  check('protected resource metadata', prm.resource === `${BASE}/api/mcp`)
  const asm = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json()
  check('authorization server metadata', asm.code_challenge_methods_supported?.includes('S256'))

  // 3. Registro dinámico.
  const reg = await fetch(asm.registration_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'e2e', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }),
  })
  const client = await reg.json()
  check('DCR → 201', reg.status === 201)
  const evil = await fetch(asm.registration_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ redirect_uris: ['https://evil.example/cb'] }),
  })
  check('DCR rechaza redirect ajena', evil.status === 400)

  // 4. Autorización con PKCE.
  const verifier = randomBytes(40).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'st4te',
    resource: `${BASE}/api/mcp`,
  })
  const page = await fetch(`${asm.authorization_endpoint}?${params}`, { redirect: 'manual' })
  check('GET authorize → formulario', page.status === 200 && (await page.text()).includes('password'))
  // Chrome aplica form-action también a la redirección que sigue al POST.
  check('la CSP deja volver a claude.ai', /form-action [^;]*https:\/\/claude\.ai/.test(page.headers.get('content-security-policy') ?? ''))

  const post = (password: string) => {
    const form = new URLSearchParams(params)
    form.set('password', password)
    return fetch(asm.authorization_endpoint, { method: 'POST', body: form, redirect: 'manual' })
  }
  const wrong = await post('no-es-la-clave')
  check('contraseña incorrecta → 401 sin código', wrong.status === 401)
  const right = await post(process.env.APP_PASSWORD ?? '')
  const location = new URL(right.headers.get('location') ?? 'http://x/')
  check('contraseña correcta → 302 con code y state', right.status === 302 && !!location.searchParams.get('code') && location.searchParams.get('state') === 'st4te')

  // 5. Token.
  const tokenRes = await fetch(asm.token_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: location.searchParams.get('code') ?? '',
      code_verifier: verifier,
      redirect_uri: REDIRECT,
      client_id: client.client_id,
    }),
  })
  const tokens = await tokenRes.json()
  check('token → access + refresh', tokenRes.status === 200 && !!tokens.access_token && !!tokens.refresh_token)
  const badPkce = await fetch(asm.token_endpoint, {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'authorization_code', code: location.searchParams.get('code') ?? '', code_verifier: 'x'.repeat(50), client_id: client.client_id }),
  })
  check('PKCE incorrecto → 400', badPkce.status === 400)
  const refreshRes = await fetch(asm.token_endpoint, {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: client.client_id }),
  })
  check('refresh → nuevo access', refreshRes.status === 200)

  // 6. Cliente MCP con el token.
  const mcp = new Client({ name: 'e2e', version: '1.0.0' })
  await mcp.connect(
    new StreamableHTTPClientTransport(new URL(`${BASE}/api/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
    })
  )
  const { tools } = await mcp.listTools()
  console.log('     herramientas:', tools.map((t) => t.name).join(', '))
  check('5 herramientas', tools.length === 5)
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await mcp.callTool({ name, arguments: args })
    return { isError: !!r.isError, text: text(r), json: r.isError ? null : JSON.parse(text(r)) }
  }

  const before = await call('get_weight_summary')
  check('get_weight_summary lee Firestore', before.json?.dashboard.daysTracked > 500, `${before.json?.dashboard.daysTracked} días`)
  console.log('     tendencia:', JSON.stringify(before.json?.trend))
  const weeks = await call('get_weight_history', { group: 'week' })
  check('historial por semana', weeks.json?.weeks.length >= 4 && weeks.json.includesAutoFilled === false)
  const month = await call('get_weight_history', { from: '2026-11-01', to: '2026-11-30' })
  check('historial por registro', month.json?.entries.length > 0 && !!month.json.entries[0].id, `${month.json?.count} en noviembre`)

  // 7. Escribir, corregir y borrar en fechas sin datos reales.
  const D1 = '2000-01-01'
  const D2 = '2000-01-02'
  const read = () => call('get_weight_history', { from: D1, to: D2 })
  const empty = (await read()).json?.count === 0
  check('fechas de prueba vacías', empty)
  if (!empty) process.exit(1)
  try {
    const saved = await call('log_weight', { weight_kg: 75.5, date: D1, time: '08:00', notes: 'PRUEBA MCP' })
    check('log_weight guarda', saved.json?.saved.weightKg === 75.5 && saved.json.saved.source === 'manual', saved.text.slice(0, 80))
    const dup = await call('log_weight', { weight_kg: 75.5, date: D1, time: '08:00' })
    check('no duplica el mismo día', dup.isError && (await read()).json?.count === 1)
    const second = await call('log_weight', { weight_kg: 75.1, date: D1, time: '20:00', allow_second: true })
    check('allow_second carga otra y compara', second.json?.changeKg === -0.4)
    const edited = await call('edit_weight', { id: saved.json?.saved.id, weight_kg: 76, notes: null })
    check('edit_weight corrige', edited.json?.saved.weightKg === 76 && edited.json.saved.notes === null && edited.json.saved.time === '08:00')

    await createEntry({ id: randomUUID(), date: D2, time: '23:00', weightKg: 75.1, notes: 'PRUEBA MCP', source: 'auto-filled' })
    const avg = await call('get_weight_history', { from: D1, to: D2, group: 'week' })
    check('los promedios dejan afuera el autocompletado', avg.json?.count === 2)
    const replaced = await call('log_weight', { weight_kg: 74.9, date: D2, time: '09:00' })
    const after2 = await call('get_weight_history', { from: D2, to: D2 })
    check('reemplaza el autocompletado', replaced.json?.replacedAutoFilled === true && after2.json?.count === 1 && after2.json.entries[0].source === 'manual')
  } finally {
    for (const e of (await read()).json?.entries ?? []) {
      const del = await call('delete_weight', { id: e.id })
      check(`delete_weight ${e.date} ${e.time}`, !del.isError)
    }
  }
  check('fechas de prueba vacías otra vez', (await read()).json?.count === 0)
  const after = await call('get_weight_summary')
  check('el resumen quedó igual que antes', after.text === before.text)

  check('futuro rechazado', (await call('log_weight', { weight_kg: 70, date: '2099-01-01', time: '08:00' })).isError)
  check('peso absurdo rechazado', (await call('log_weight', { weight_kg: 714 })).isError)
  check('día pasado sin hora rechazado', (await call('log_weight', { weight_kg: 70, date: D1 })).isError)
  check('borrar un id inexistente da error', (await call('delete_weight', { id: 'no-existe' })).isError)

  // 8. Token fijo MCP_TOKEN.
  if (process.env.MCP_TOKEN) {
  const staticRes = await fetch(`${BASE}/api/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.MCP_TOKEN}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })
  check('MCP_TOKEN fijo también entra', staticRes.status === 200, `status ${staticRes.status}`)
  }

  await mcp.close()
  console.log(failures === 0 ? '\nTODO OK' : `\n${failures} FALLAS`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
