import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { buildMonthlyAverages, buildWeeklyAverages, computeStats } from '@/lib/calculations'
import { createEntry, deleteEntry, getEntry, listEntries, updateEntry } from '@/lib/firestore'
import { getTodayBsAs } from '@/lib/utils'
import type { SummaryStats, WeightEntry } from '@/types'

/**
 * Las herramientas del conector MCP. Leen y escriben con las mismas funciones
 * que el dashboard y el bot (`lib/firestore`, `lib/calculations`). Lo único
 * propio es separar las pesadas reales de los registros `auto-filled`, que son
 * copias del último peso y aplanan cualquier promedio.
 */

function isValidDate(value: string): boolean {
  const d = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value
}

const DATE = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha YYYY-MM-DD')
  .refine(isValidDate, 'Fecha inválida')
const TIME = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Hora HH:mm')
// Mismo rango que acepta el bot de Telegram.
const WEIGHT = z.number().min(30).max(300)

function ok(data: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] }
}

function fail(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true }
}

/** Corre la herramienta y convierte cualquier excepción en un error legible. */
async function guard(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn()
  } catch (err) {
    return fail(`Error: ${err instanceof Error ? err.message : String(err)}`)
  }
}

function entryOut(e: WeightEntry) {
  return {
    id: e.id,
    date: e.date,
    time: e.time.slice(0, 5),
    weightKg: e.weightKg,
    notes: e.notes ?? null,
    source: e.source,
  }
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function shiftDate(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

function nowTimeBsAs(): string {
  return new Date().toLocaleTimeString('en-GB', {
    timeZone: 'America/Argentina/Buenos_Aires',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
}

const isReal = (e: WeightEntry) => e.source !== 'auto-filled'

/** Promedio de las pesadas reales entre dos fechas: la última de cada día. */
function realAverage(real: WeightEntry[], from: string, to: string) {
  const byDate = new Map<string, WeightEntry>()
  for (const e of real) {
    if (e.date < from || e.date > to) continue
    const seen = byDate.get(e.date)
    if (!seen || e.time > seen.time) byDate.set(e.date, e)
  }
  const kg = [...byDate.values()].map((e) => e.weightKg)
  return { from, to, weighings: kg.length, avgKg: kg.length ? round2(kg.reduce((a, b) => a + b, 0) / kg.length) : null }
}

const READ = { readOnlyHint: true, openWorldHint: false }

export function registerWeightTools(server: McpServer): void {
  server.registerTool(
    'get_weight_summary',
    {
      title: 'Resumen de peso',
      description:
        'Cómo viene el peso: última pesada real, promedio de los últimos 7 días contra los 7 anteriores y de 30 días (solo pesadas reales), ' +
        'si hoy ya se pesó, y los números que muestra el dashboard (racha, máximo, mínimo, IMC), que sí cuentan los autocompletados. ' +
        'El objetivo de peso no está acá: Luca lo edita en el navegador y no se guarda en la base.',
      inputSchema: {},
      annotations: READ,
    },
    async () =>
      guard(async () => {
        const entries = await listEntries({ direction: 'asc' })
        const real = entries.filter(isReal)
        const today = getTodayBsAs()
        const last7 = realAverage(real, shiftDate(today, -6), today)
        const previous7 = realAverage(real, shiftDate(today, -13), shiftDate(today, -7))
        const last = real.at(-1)
        const dashboard: Partial<SummaryStats> = computeStats(entries)
        delete dashboard.goalWeight
        delete dashboard.diffFromGoal
        return ok({
          today,
          weighedToday: last?.date === today,
          lastWeighing: last ? entryOut(last) : null,
          trend: {
            last7Days: last7,
            previous7Days: previous7,
            changeKg: last7.avgKg !== null && previous7.avgKg !== null ? round2(last7.avgKg - previous7.avgKg) : null,
            last30Days: realAverage(real, shiftDate(today, -29), today),
          },
          dashboard,
        })
      })
  )

  server.registerTool(
    'get_weight_history',
    {
      title: 'Historial de peso',
      description:
        'Registros de peso en un rango, o promedios por semana (lunes a domingo) o por mes. Sin fechas: últimos 30 días. ' +
        'group "entries" devuelve cada registro con su id (hace falta para corregir o borrar). ' +
        'Los promedios dejan afuera los autocompletados salvo include_auto_filled.',
      inputSchema: {
        from: DATE.optional().describe('Desde, inclusive'),
        to: DATE.optional().describe('Hasta, inclusive. Por defecto, hoy'),
        group: z.enum(['entries', 'week', 'month']).default('entries'),
        include_auto_filled: z
          .boolean()
          .optional()
          .describe('Incluir los registros autocompletados. Por defecto sí en "entries" (van marcados) y no en los promedios'),
      },
      annotations: READ,
    },
    async ({ from, to, group, include_auto_filled }) =>
      guard(async () => {
        const end = to ?? getTodayBsAs()
        const start = from ?? shiftDate(end, -29)
        if (start > end) return fail('"from" es posterior a "to".')
        const all = await listEntries({ from: start, to: end, direction: 'asc' })
        const withAuto = include_auto_filled ?? group === 'entries'
        const rows = withAuto ? all : all.filter(isReal)
        const base = { from: start, to: end, includesAutoFilled: withAuto, count: rows.length }
        if (group === 'week') return ok({ ...base, weeks: buildWeeklyAverages(rows) })
        if (group === 'month') return ok({ ...base, months: buildMonthlyAverages(rows) })
        return ok({ ...base, entries: rows.map(entryOut) })
      })
  )

  server.registerTool(
    'log_weight',
    {
      title: 'Cargar peso',
      description:
        'Carga una pesada. Sin fecha ni hora usa las de ahora. Si ese día solo tenía un autocompletado, lo reemplaza. ' +
        'Si ya había una pesada real no carga otra: devuelve la que está, para corregirla con edit_weight o repetir con allow_second.',
      inputSchema: {
        weight_kg: WEIGHT.describe('Peso en kg, por ejemplo 71.4'),
        date: DATE.optional().describe('Por defecto, hoy'),
        time: TIME.optional().describe('Hora de la pesada. Por defecto, ahora. Para un día pasado es obligatoria'),
        notes: z.string().max(300).optional(),
        allow_second: z.boolean().default(false).describe('true solo si Luca se pesó dos veces ese día'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ weight_kg, date, time, notes, allow_second }) =>
      guard(async () => {
        const today = getTodayBsAs()
        const day = date ?? today
        if (day > today) return fail(`No se puede cargar a futuro: hoy es ${today}.`)
        if (day < today && !time) return fail('Para un día pasado hace falta la hora de la pesada (time).')
        const at = time ?? nowTimeBsAs()

        const sameDay = await listEntries({ from: day, to: day })
        const real = sameDay.filter(isReal)
        if (real.length > 0 && !allow_second) {
          return fail(
            `El ${day} ya tiene una pesada; no cargué nada. Para corregirla usá edit_weight con su id.\n` +
              JSON.stringify(real.map(entryOut), null, 2)
          )
        }

        const auto = sameDay.find((e) => !isReal(e))
        const saved = auto
          ? await updateEntry(auto.id, { weightKg: weight_kg, time: at, notes: notes ?? null, source: 'manual' })
          : await createEntry({ id: randomUUID(), date: day, time: at, weightKg: weight_kg, notes: notes ?? null, source: 'manual' })
        if (!saved) return fail('No se pudo guardar.')

        // Contra la pesada real anterior a esta, no contra un autocompletado.
        const before = (await listEntries({ from: shiftDate(day, -60), to: day })).find(
          (e) => isReal(e) && e.id !== saved.id && `${e.date} ${e.time}` < `${saved.date} ${saved.time}`
        )
        return ok({
          saved: entryOut(saved),
          replacedAutoFilled: !!auto,
          previousWeighing: before ? entryOut(before) : null,
          changeKg: before ? round2(saved.weightKg - before.weightKg) : null,
        })
      })
  )

  server.registerTool(
    'edit_weight',
    {
      title: 'Corregir peso',
      description:
        'Corrige el peso, la hora o la nota de un registro (id de get_weight_history). La fecha no se cambia: para eso, borrarlo y cargarlo de nuevo.',
      inputSchema: {
        id: z.string().min(1).max(100).regex(/^[^/]+$/),
        weight_kg: WEIGHT.optional(),
        time: TIME.optional(),
        notes: z.string().max(300).nullable().optional().describe('null borra la nota'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ id, weight_kg, time, notes }) =>
      guard(async () => {
        if (weight_kg === undefined && time === undefined && notes === undefined) return fail('No hay nada para cambiar.')
        const before = await getEntry(id)
        if (!before) return fail('No existe un registro con ese id.')
        const fixesAuto = !isReal(before) && weight_kg !== undefined
        const saved = await updateEntry(id, {
          weightKg: weight_kg,
          time,
          // Un autocompletado con el peso corregido pasa a ser una pesada real.
          notes: notes === undefined && fixesAuto ? null : notes,
          source: fixesAuto ? 'manual' : undefined,
        })
        if (!saved) return fail('No se pudo guardar.')
        return ok({ before: entryOut(before), saved: entryOut(saved) })
      })
  )

  server.registerTool(
    'delete_weight',
    {
      title: 'Borrar peso',
      description: 'Borra un registro (id de get_weight_history). No se puede deshacer: confirmalo antes con Luca.',
      inputSchema: { id: z.string().min(1).max(100).regex(/^[^/]+$/) },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) =>
      guard(async () => {
        const entry = await getEntry(id)
        if (!entry) return fail('No existe un registro con ese id.')
        await deleteEntry(id)
        return ok({ deleted: entryOut(entry) })
      })
  )
}
