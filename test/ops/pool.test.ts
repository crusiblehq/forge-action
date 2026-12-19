import { expect, it } from 'vitest'
import { declaresInput } from '../../src/ops/pool.js'
import { exec } from './helpers.js'

const D = 'POST /repos/o/r/actions/workflows/ci.yml/dispatches'
const RUNNERS = 'GET /repos/o/r/actions/runners?per_page=100&page=1'
const QUEUED = 'GET /repos/o/r/actions/workflows/ci.yml/runs?status=queued&per_page=1'
const FILE = 'GET /repos/o/r/contents/.github/workflows/ci.yml?ref=feat'
const yml = (withPool: boolean) =>
  `on:\n  workflow_dispatch:\n    inputs:\n      lane:\n        type: string\n${withPool ? '      pool:\n        type: string\n' : ''}jobs: {}\n`
const file = (withPool: boolean) => ({
  status: 200,
  body: { content: Buffer.from(yml(withPool)).toString('base64'), encoding: 'base64' }
})
const host = (busy: boolean, n = 1) =>
  Array.from({ length: n }, (_, k) => ({
    name: `h-${k}`,
    status: 'online',
    busy,
    labels: [{ name: 'self-hosted' }, { name: 'crusible-host' }]
  }))
const arc = (n: number) =>
  Array.from({ length: n }, (_, k) => ({ name: `arc-r-${k}`, status: 'online', busy: true, labels: [] }))
const base = {
  workflow: 'ci.yml',
  ref: 'feat',
  pr: '9',
  inputs: '{"lane":"ci"}',
  'pool-input': 'pool',
  'pool-enabled': 'true',
  'pool-arc-max': '3',
  'pool-host-label': 'crusible-host',
  'pool-arc-name-prefix': 'arc-r-',
  'retry-unknown-inputs': 'false'
}
const queued = (n: number) => ({ status: 200, body: { total_count: n, workflow_runs: [] } })
const run = (
  over: Record<string, string>,
  runners: unknown,
  declared = true,
  extra: Record<string, unknown> = {},
  q: unknown = queued(0)
) =>
  exec(
    'dispatch',
    { ...base, ...over },
    {
      [D]: { status: 204 },
      [RUNNERS]: runners as never,
      [QUEUED]: q as never,
      [FILE]: file(declared)
    },
    extra
  )

it('idle 1 and queued 0 -> host, no pool input sent, no workflow read', async () => {
  const r = await run({}, { status: 200, body: { runners: [...host(true, 2), ...host(false, 1), ...arc(1)] } })
  expect(r.verdict.pool).toBe('host')
  expect(r.verdict.pool_reason).toMatch(/host idle 1, queued 0, arc registered 1 of max 3: host has idle capacity/)
  expect(r.calls.find((c) => c.key.includes('contents'))).toBeUndefined()
  expect(r.calls.at(-1)!.body.inputs).toEqual({ lane: 'ci', pr: '9' })
})

it('idle 4 with queued 88 -> arc: host is maxed', async () => {
  const r = await run(
    {},
    { status: 200, body: { runners: [...host(false, 4), ...host(true, 25)] } },
    true,
    {},
    queued(88)
  )
  expect(r.verdict.pool).toBe('arc')
  expect(r.verdict.pool_reason).toMatch(/host idle 4, queued 88, arc registered 0 of max 3: host maxed/)
  expect(r.calls.at(-1)!.body.inputs).toEqual({ lane: 'ci', pr: '9', pool: 'arc' })
  expect(r.log).toMatch(/pool=arc reason=host idle 4, queued 88/)
})

it('idle 4 with queued 2 -> host', async () => {
  const r = await run({}, { status: 200, body: { runners: host(false, 4) } }, true, {}, queued(2))
  expect(r.verdict.pool).toBe('host')
  expect(r.verdict.pool_reason).toMatch(/idle 4, queued 2.*idle capacity/)
  expect(r.calls.at(-1)!.body.inputs.pool).toBeUndefined()
})

it('idle equal to queued counts as maxed -> arc', async () => {
  const r = await run({}, { status: 200, body: { runners: host(false, 4) } }, true, {}, queued(4))
  expect(r.verdict.pool).toBe('arc')
})

it('idle 0 -> arc without a queue read', async () => {
  const r = await run({}, { status: 200, body: { runners: host(true, 5) } })
  expect(r.verdict.pool).toBe('arc')
  expect(r.verdict.pool_reason).toMatch(/host idle 0, queued unread/)
  expect(r.calls.some((c) => c.key.includes('workflows/ci.yml/runs'))).toBe(false)
})

it('ARC at max -> host even when idle <= queued, and the queue is not read', async () => {
  const r = await run({}, { status: 200, body: { runners: [...host(false, 4), ...arc(3)] } }, true, {}, queued(88))
  expect(r.verdict.pool).toBe('host')
  expect(r.verdict.pool_reason).toMatch(/both pools full/)
  expect(r.calls.some((c) => c.key.includes('workflows/ci.yml/runs'))).toBe(false)
})

it('a queue read that fails or lacks total_count -> host, failing open with the reason, dispatch still sent', async () => {
  for (const q of [
    { status: 500, body: { message: 'boom' } },
    { status: 403, body: { message: 'denied' } },
    { status: 404, body: {} },
    { status: 200, body: {} },
    { status: 200, body: { total_count: 'x' } }
  ]) {
    const r = await run({}, { status: 200, body: { runners: host(false, 4) } }, true, {}, q)
    expect(r.code).toBe(0)
    expect(r.verdict.pool).toBe('host')
    expect(r.verdict.pool_reason).toMatch(/queue unreadable, failing open/)
    expect(r.calls.at(-1)!.key).toBe(D)
  }
})

it('host full and ARC under max -> arc, and the pool input is sent', async () => {
  const r = await run({}, { status: 200, body: { runners: [...host(true, 27), ...arc(2)] } })
  expect(r.verdict.pool).toBe('arc')
  expect(r.verdict.pool_reason).toMatch(/host idle 0, queued unread, arc registered 2 of max 3/)
  expect(r.calls.at(-1)!.body.inputs).toEqual({ lane: 'ci', pr: '9', pool: 'arc' })
  expect(r.log).toMatch(/pool=arc reason=/)
})

it('both full -> host, never arc', async () => {
  const r = await run({}, { status: 200, body: { runners: [...host(true, 27), ...arc(3)] } })
  expect(r.verdict.pool).toBe('host')
  expect(r.verdict.pool_reason).toMatch(/both pools full/)
  expect(r.calls.at(-1)!.body.inputs.pool).toBeUndefined()
})

it('an offline or draining runner is not host-idle', async () => {
  const off = { name: 'h-off', status: 'offline', busy: false, labels: [{ name: 'crusible-host' }] }
  const drain = { name: 'h-d', status: 'online', busy: false, labels: [{ name: 'crusible-draining' }] }
  const r = await run({}, { status: 200, body: { runners: [...host(true, 5), off, drain] } })
  expect(r.verdict.pool).toBe('arc')
})

it('arc max empty, non-integer or below 1 -> host "arc max unset" with no runners read', async () => {
  for (const v of ['', 'abc', '0', '-2', '3.5']) {
    const r = await run({ 'pool-arc-max': v }, { status: 200, body: { runners: [] } })
    expect(r.verdict.pool).toBe('host')
    expect(r.verdict.pool_reason).toBe('arc max unset')
    expect(r.calls.some((c) => c.key.includes('runners'))).toBe(false)
  }
})

it('kill switch off or unset -> host without any read', async () => {
  for (const v of ['', 'false', 'TRUE']) {
    const r = await run({ 'pool-enabled': v }, { status: 200, body: { runners: [] } })
    expect(r.verdict.pool).toBe('host')
    expect(r.calls.length).toBe(1)
  }
})

it('missing host label or ARC prefix -> host', async () => {
  const r = await run({ 'pool-host-label': '' }, { status: 200, body: { runners: [] } })
  expect(r.verdict.pool).toBe('host')
})

it('a missing ARC prefix -> host', async () => {
  const r = await run({ 'pool-arc-name-prefix': '' }, { status: 200, body: { runners: [] } })
  expect(r.verdict.pool).toBe('host')
  expect(r.verdict.pool_reason).toMatch(/unset/)
})

it('a runners list longer than max-pages -> host', async () => {
  const full = { status: 200, body: { runners: host(true, 100) } }
  const r = await run({ 'max-pages': '1' }, full)
  expect(r.verdict.pool).toBe('host')
  expect(r.verdict.pool_reason).toMatch(/runners unreadable.*more than 1 pages/)
})

it('a 422 that drops the pool input reports host, not arc', async () => {
  const r = await exec(
    'dispatch',
    { ...base, 'retry-unknown-inputs': 'true' },
    {
      [D]: [{ status: 422, body: { message: 'Unexpected inputs provided: ["pool"]' } }, { status: 204 }],
      [RUNNERS]: { status: 200, body: { runners: host(true, 3) } },
      [FILE]: file(true)
    }
  )
  expect(r.verdict.dropped).toEqual(['pool'])
  expect(r.verdict.pool).toBe('host')
  expect(r.verdict.pool_reason).toMatch(/dropped by a 422/)
})

it('a runners-token echoed by a failing runners read is scrubbed from the reason', async () => {
  const r = await run(
    { 'runners-token': 'rt_SECRET' },
    { status: 403, body: { message: 'denied rt_SECRET tok_SECRET' } }
  )
  expect(r.verdict.pool_reason).not.toMatch(/rt_SECRET|tok_SECRET/)
  expect(r.log.replace('::add-mask::rt_SECRET', '')).not.toMatch(/rt_SECRET/)
})

it('a runners read refused (403, 404) or failing -> host, the dispatch still goes out', async () => {
  for (const status of [403, 404, 500]) {
    const r = await run({}, { status, body: { message: 'nope' } })
    expect(r.code).toBe(0)
    expect(r.verdict.pool).toBe('host')
    expect(r.verdict.pool_reason).toMatch(/runners unreadable/)
    expect(r.calls.at(-1)!.key).toBe(D)
  }
})

it('a head workflow without the pool input -> host', async () => {
  const r = await run({}, { status: 200, body: { runners: host(true, 3) } }, false)
  expect(r.verdict.pool).toBe('host')
  expect(r.verdict.pool_reason).toMatch(/lacks the pool input/)
  expect(r.calls.at(-1)!.body.inputs.pool).toBeUndefined()
})

it('an unreadable head workflow -> host', async () => {
  const r = await exec(
    'dispatch',
    base,
    { [D]: { status: 204 }, [RUNNERS]: { status: 200, body: { runners: host(true, 3) } }, [FILE]: { status: 500 } },
    {}
  )
  expect(r.verdict.pool).toBe('host')
})

it('without pool-input the dispatch is the old one: no runners read, no pool in the verdict', async () => {
  const r = await exec('dispatch', { workflow: 'ci.yml', ref: 'feat', pr: '9' }, { [D]: { status: 204 } })
  expect(r.calls.length).toBe(1)
  expect(r.verdict.pool).toBeUndefined()
})

it('runners-token reads the runners and is masked; the job token dispatches', async () => {
  const r = await run(
    { 'runners-token': 'rt_SECRET' },
    { status: 200, body: { runners: [...host(true, 3), ...arc(0)] } }
  )
  expect(r.log).toMatch(/::add-mask::rt_SECRET/)
  const rd = r.calls.find((c) => c.key.includes('runners'))!
  expect(rd.auth).toBe('Bearer rt_SECRET')
  expect(r.calls.find((c) => c.key === D)!.auth).toBe('Bearer tok_SECRET')
  expect(r.calls.find((c) => c.key.includes('contents'))!.auth).toBe('Bearer tok_SECRET')
  expect(r.outputs).not.toMatch(/rt_SECRET/)
})

it('a runners-token echoed in an error is scrubbed', async () => {
  const r = await exec(
    'dispatch',
    { ...base, 'runners-token': 'rt_SECRET' },
    { [D]: { status: 403, body: { message: 'bad rt_SECRET' } } }
  )
  expect(r.code).toBe(1)
  expect(r.log.replace('::add-mask::rt_SECRET', '')).not.toMatch(/rt_SECRET/)
})

it('op runners uses runners-token when set', async () => {
  const r = await exec(
    'runners',
    { scope: 'repo', 'runners-token': 'rt_SECRET' },
    { 'GET /repos/o/r/actions/runners?per_page=100&page=1': { status: 200, body: { runners: [] } } }
  )
  expect(r.calls[0]!.auth).toBe('Bearer rt_SECRET')
})

it('declaresInput: nested key only, comments and other sections ignored', () => {
  expect(declaresInput(yml(true), 'pool')).toBe(true)
  expect(declaresInput(yml(false), 'pool')).toBe(false)
  expect(declaresInput('on:\n  push:\njobs:\n  pool:\n', 'pool')).toBe(false)
  expect(declaresInput('on:\n  workflow_dispatch:\n    inputs:\n      lane: {}\n      # pool:\n', 'pool')).toBe(false)
  expect(declaresInput(undefined, 'pool')).toBe(false)
  expect(declaresInput(yml(true), 'po ol')).toBe(false)
})
