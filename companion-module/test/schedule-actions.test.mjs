import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cueIdOf, scheduleActions } from '../dist/actions.js'
import { PclClient, PclError, loadSchedules, toPipelineSchedule } from '../dist/api.js'
import {
	pipelineValuesAll,
	pipelineDisconnectedValues,
	pipelineVarId,
	scheduleCueChoices,
	scheduleNextLabel,
	scheduleRunningCue,
} from '../dist/state.js'

const ok = (data) => new Response(JSON.stringify({ success: true, data, error: null }), { status: 200 })
const fail = (status, error) => new Response(JSON.stringify({ success: false, data: null, error }), { status })

function recordingClient(handler) {
	const calls = []
	const fetchImpl = async (url, init) => {
		calls.push({
			url: url.replace('http://10.0.0.5:3020', ''),
			method: init.method,
			body: init.body ? JSON.parse(init.body) : undefined,
		})
		return handler(url, init)
	}
	return { c: new PclClient({ host: '10.0.0.5', port: 3020, apiKey: 'k'.repeat(32), fetchImpl }), calls }
}

const cue = (id, label = id) => ({ id, label, enabled: true, kind: 'break' })

// A self object shaped like the module instance, with a recording client and the real error capture.
function harness(schedules = {}, client = {}) {
	const errors = []
	const self = {
		pipelineNames: () => ['main'],
		schedules: () => schedules,
		client: () => client,
		run: async (_label, fn) => {
			try {
				await fn()
			} catch (err) {
				errors.push({ message: err.message, status: err.status })
			}
		},
	}
	return { self, errors }
}

test('schedule run and abort call the client with the pipeline and cue', async () => {
	const calls = []
	const rec =
		(name) =>
		async (...args) =>
			calls.push([name, ...args])
	const { self, errors } = harness(
		{ main: { cues: [cue('mid-1')], running: null, next: null } },
		{ scheduleRun: rec('run'), scheduleAbort: rec('abort') },
	)
	const a = scheduleActions(self)
	await a.schedule_run.callback({ options: { pipeline: 'main', cue: 'mid-1' } })
	await a.schedule_run.callback({ options: { pipeline: 'main', cue: '  mid-2  ' } })
	await a.schedule_abort.callback({ options: { pipeline: 'main' } })
	assert.deepEqual(calls, [
		['run', 'main', 'mid-1'],
		['run', 'main', 'mid-2'],
		['abort', 'main'],
	])
	assert.deepEqual(errors, [])
})

test('a cue id that the console rule refuses is a 400 and never reaches the client', async () => {
	const calls = []
	const { self, errors } = harness({}, { scheduleRun: async (...args) => calls.push(args) })
	const a = scheduleActions(self)
	await a.schedule_run.callback({ options: { pipeline: 'main', cue: '../abort' } })
	await a.schedule_run.callback({ options: { pipeline: 'main', cue: '   ' } })
	assert.deepEqual(calls, [])
	assert.deepEqual(errors, [
		{ message: 'invalid cue id: ../abort', status: 400 },
		{ message: 'invalid cue id: (empty)', status: 400 },
	])
	assert.throws(() => cueIdOf('a'.repeat(65)), /invalid cue id/)
})

test('console 4xx and unreachable errors reach the action wrapper', async () => {
	const { self, errors } = harness(
		{},
		{
			scheduleRun: async () => {
				throw new PclError('cue already running', 409)
			},
			scheduleAbort: async () => {
				throw new PclError('console unreachable: refused', 0)
			},
		},
	)
	const a = scheduleActions(self)
	await a.schedule_run.callback({ options: { pipeline: 'main', cue: 'mid-1' } })
	await a.schedule_abort.callback({ options: { pipeline: 'main' } })
	assert.deepEqual(errors, [
		{ message: 'cue already running', status: 409 },
		{ message: 'console unreachable: refused', status: 0 },
	])
})

test('cue dropdown choices come from the polled schedules', () => {
	const { self } = harness({
		main: { cues: [cue('mid-1', 'Mid-roll'), cue('end')], running: null, next: null },
		other: null,
	})
	const def = scheduleActions(self).schedule_run
	const field = def.options.find((o) => o.id === 'cue')
	assert.deepEqual(field.choices, [
		{ id: 'mid-1', label: 'main: mid-1 Mid-roll' },
		{ id: 'end', label: 'main: end end' },
	])
	assert.equal(field.allowCustom, true)
	assert.equal(field.default, 'mid-1')
})

test('client: GET schedule, run and abort use the Bearer key and the documented paths', async () => {
	const { c, calls } = recordingClient((url) => {
		if (url.endsWith('/schedule'))
			return ok({ cues: [cue('mid-1')], schedule: { running: null, next: null, cues: [] } })
		return ok({ ok: true })
	})
	const sched = await c.pipelineSchedule('main')
	await c.scheduleRun('main', 'mid-1')
	await c.scheduleRun('main x', 'a b')
	await c.scheduleAbort('main')
	assert.deepEqual(sched, { cues: [cue('mid-1')], running: null, next: null })
	assert.deepEqual(
		calls.map((x) => [x.method, x.url, x.body]),
		[
			['GET', '/api/pipelines/main/schedule', undefined],
			['POST', '/api/pipelines/main/schedule/mid-1/run', {}],
			['POST', '/api/pipelines/main%20x/schedule/a%20b/run', {}],
			['POST', '/api/pipelines/main/schedule/abort', {}],
		],
	)
})

test('client: a 409 on run keeps its message; unreachable is status 0', async () => {
	const { c } = recordingClient(() => fail(409, 'mid-1 is already running'))
	await assert.rejects(
		c.scheduleRun('main', 'mid-1'),
		(e) => e.status === 409 && e.message === 'mid-1 is already running',
	)
	const down = new PclClient({
		host: '10.0.0.5',
		port: 3020,
		apiKey: 'k',
		fetchImpl: async () => {
			throw new TypeError('fetch failed')
		},
	})
	await assert.rejects(down.scheduleAbort('main'), (e) => e instanceof PclError && e.status === 0)
})

test('toPipelineSchedule reads cues and running/next from the GET answer', () => {
	const running = { cueId: 'mid-1', itemIndex: 0, startedAt: '2026-12-08T20:00:00Z', endsAt: null }
	const next = { cueId: 'end', at: '2026-12-08T21:00:00Z' }
	const v = toPipelineSchedule({ cues: [cue('mid-1')], schedule: { cues: [], running, next, alerts: [] } })
	assert.deepEqual(v, { cues: [cue('mid-1')], running, next })
	assert.deepEqual(toPipelineSchedule({ cues: [], schedule: {} }), { cues: [], running: null, next: null })
})

test('loadSchedules: encode pipelines are read, passthrough skipped, failures become null', async () => {
	const seen = []
	const client = {
		pipelineSchedule: async (name) => {
			seen.push(name)
			if (name === 'gone') throw new PclError('unknown pipeline', 404)
			if (name === 'busy') throw new PclError('switcher is unreachable', 503)
			if (name === 'down') throw new PclError('console unreachable', 0)
			if (name === 'passthrough') throw new PclError('is a passthrough pipeline', 409)
			return { cues: [cue(name)], running: null, next: null }
		},
	}
	const out = await loadSchedules(client, [
		{ name: 'main', switcher: { reachable: true } },
		{ name: 'gone', switcher: {} },
		{ name: 'busy', switcher: {} },
		{ name: 'down', switcher: {} },
		{ name: 'audio', switcher: null },
		{ name: 'passthrough', switcher: undefined },
	])
	assert.deepEqual(seen, ['main', 'gone', 'busy', 'down', 'passthrough'])
	assert.deepEqual(out, {
		main: { cues: [cue('main')], running: null, next: null },
		gone: null,
		busy: null,
		down: null,
		passthrough: null,
	})
})

test('schedule helpers: running cue, next label (falls back to id), cue choices across pipelines', () => {
	const running = { cueId: 'mid-1', itemIndex: 1, startedAt: 'x', endsAt: null }
	const s = { cues: [cue('mid-1', 'Mid-roll'), cue('end')], running, next: { cueId: 'end', at: 'T' } }
	assert.equal(scheduleRunningCue(s), 'mid-1')
	assert.equal(scheduleRunningCue({ ...s, running: null }), null)
	assert.equal(scheduleRunningCue(null), null)
	assert.equal(scheduleNextLabel(s), 'end')
	assert.equal(
		scheduleNextLabel({ cues: [cue('mid-1', 'Mid-roll')], running: null, next: { cueId: 'mid-1', at: 'T' } }),
		'Mid-roll',
	)
	assert.equal(scheduleNextLabel({ cues: [], running: null, next: { cueId: 'ghost', at: 'T' } }), 'ghost')
	assert.equal(scheduleNextLabel({ cues: [], running: null, next: null }), '')
	assert.deepEqual(
		scheduleCueChoices({
			a: { cues: [cue('x', 'one')], running: null, next: null },
			b: { cues: [cue('x'), cue('y')], running: null, next: null },
			c: null,
		}),
		[
			{ id: 'x', label: 'a: x one' },
			{ id: 'y', label: 'b: y y' },
		],
	)
})

test('pipeline variables carry running cue, next label and next time', () => {
	const pipe = {
		name: 'main',
		enabled: true,
		status: { state: 'on-air' },
		switcher: { reachable: true, role: 'PRIMARY' },
	}
	const schedule = {
		cues: [cue('mid-1', 'Mid-roll ad')],
		running: { cueId: 'mid-1', itemIndex: 0, startedAt: 'S', endsAt: 'E' },
		next: { cueId: 'mid-1', at: '2026-12-08T20:00:00Z' },
	}
	const v = pipelineValuesAll([pipe], { main: schedule })
	assert.equal(v[pipelineVarId('main', 'sched_running')], 'mid-1')
	assert.equal(v[pipelineVarId('main', 'sched_next')], 'Mid-roll ad')
	assert.equal(v[pipelineVarId('main', 'sched_next_at')], '2026-12-08T20:00:00Z')

	const none = pipelineValuesAll([pipe])
	assert.equal(none[pipelineVarId('main', 'sched_running')], '')
	assert.equal(none[pipelineVarId('main', 'sched_next')], '')

	const down = pipelineDisconnectedValues(['main'])
	assert.equal(down[pipelineVarId('main', 'sched_running')], '')
	assert.equal(down[pipelineVarId('main', 'sched_next_at')], '')
})
