// Pool routing for op dispatch: pick the runner pool from live runner capacity, at dispatch time only.
import { Unreadable, type Api } from './api.js'
import { pages } from './lists.js'
import type { OpInputs } from './shared.js'

export interface PoolDecision {
  pool: 'host' | 'arc'
  why: string
}

const host = (why: string): PoolDecision => ({ pool: 'host', why })

/** Does the workflow text declare `name` under on.workflow_dispatch.inputs? An indentation scan, no YAML dependency. */
export function declaresInput(text: unknown, name: string): boolean {
  if (typeof text !== 'string' || !/^[\w-]+$/.test(name)) return false
  const lines = text.split('\n')
  const indent = (l: string) => l.length - l.trimStart().length
  const blank = (l: string) => l.trim() === '' || l.trimStart().startsWith('#')
  const wd = lines.findIndex((l) => /^\s*workflow_dispatch:\s*(#.*)?$/.test(l))
  if (wd < 0) return false
  const base = indent(lines[wd]!)
  const key = new RegExp(`^\\s*${name}:\\s*(#.*)?$`)
  let inputsIndent = -1
  let keyIndent = -1
  let seenInputs = false
  for (let i = wd + 1; i < lines.length; i++) {
    const l = lines[i]!
    if (blank(l)) continue
    const n = indent(l)
    if (n <= base) return false
    if (!seenInputs) {
      if (/^\s*inputs:\s*(#.*)?$/.test(l)) {
        seenInputs = true
        inputsIndent = n
      }
      continue
    }
    if (n <= inputsIndent) return false
    if (keyIndent < 0) keyIndent = n
    if (n === keyIndent && key.test(l)) return true
  }
  return false
}

/** Queued runs of the dispatched workflow: each holds at least one host-bound job waiting, so this is a lower bound on queued host jobs. */
async function queuedRuns(api: Api, i: OpInputs): Promise<number> {
  const d = await api.read(`/repos/${i.repository}/actions/workflows/${encodeURIComponent(i.workflow!)}/runs`, {
    query: { status: 'queued', per_page: 1 }
  })
  const n = d?.total_count
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) throw new Unreadable('queued runs: no total_count')
  return n
}

/**
 * The pool rule. `arc` only when every step holds, anything unreadable is `host`:
 * 1. pool-enabled is `true` (the kill switch).  2. pool-arc-max is an integer of at least 1; there is no default.
 * 3. host is maxed: idle online runners carrying pool-host-label <= queued runs of the workflow (forge master 2026-12-19;
 *    idle 0 is maxed without a queue read). Any idle runner beyond the queue means host takes the work.
 * 4. fewer online runners named pool-arc-name-prefix* than pool-arc-max.
 * 5. the head's workflow declares the input (a head cut before it answers 422).
 * `runners` reads with runners-token when set, else with the job token; `api` reads the queue and the workflow file.
 */
export async function choosePool(api: Api, runners: Api, i: OpInputs): Promise<PoolDecision> {
  if (i['pool-enabled'] !== 'true') return host('pool routing is off (pool-enabled is not true)')
  const max = /^\d+$/.test(i['pool-arc-max'] ?? '') ? Number(i['pool-arc-max']) : 0
  if (max < 1) return host('arc max unset')
  const hostLabel = i['pool-host-label'] ?? ''
  const prefix = i['pool-arc-name-prefix'] ?? ''
  if (!hostLabel || !prefix) return host('pool-host-label or pool-arc-name-prefix unset')
  let rows: Array<{ name: string; status: string; busy: boolean; labels: Array<{ name: string }> }>
  try {
    rows = await pages(runners, `/repos/${i.repository}/actions/runners`, {}, 'runners', Number(i['max-pages'] || 5))
  } catch (e) {
    return host(`runners unreadable: ${(e as Error).message.slice(0, 120)}`)
  }
  const online = rows.filter((r) => r.status === 'online')
  const idle = online.filter((r) => !r.busy && (r.labels ?? []).some((l) => l.name === hostLabel)).length
  const arc = online.filter((r) => r.name.startsWith(prefix)).length
  let nums = `host idle ${idle}, queued unread, arc registered ${arc} of max ${max}`
  if (idle > 0) {
    if (arc >= max) return host(`${nums}: both pools full`)
    let queued: number
    try {
      queued = await queuedRuns(api, i)
    } catch (e) {
      return host(`${nums}: queue unreadable, failing open: ${(e as Error).message.slice(0, 120)}`)
    }
    nums = `host idle ${idle}, queued ${queued}, arc registered ${arc} of max ${max}`
    if (idle > queued) return host(`${nums}: host has idle capacity`)
    nums += ': host maxed (idle <= queued)'
  } else if (arc >= max) return host(`${nums}: both pools full`)
  let declared: boolean
  try {
    const f = await api.read(`/repos/${i.repository}/contents/.github/workflows/${encodeURIComponent(i.workflow!)}`, {
      query: { ref: i.ref! }
    })
    declared = !!f && declaresInput(Buffer.from(f.content ?? '', 'base64').toString('utf8'), i['pool-input']!)
  } catch (e) {
    throw new Unreadable(`pool: workflow read failed: ${(e as Error).message}`)
  }
  return declared ? { pool: 'arc', why: nums } : host(`${nums}: head workflow lacks the ${i['pool-input']} input`)
}
