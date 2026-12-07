import { test } from 'node:test'
import assert from 'node:assert/strict'
import { switcherActions, sourceChoices } from '../dist/actions.js'
import {
	pipelineSourceRefs,
	pipelinePreviewSource,
	sourceTally,
	pipelineValuesAll,
	pipelineDisconnectedValues,
	pipelineVarId,
} from '../dist/state.js'
import { C2CClient } from '../dist/api.js'

const pipe = (over = {}) => ({
	name: 'main',
	label: 'Main',
	enabled: true,
	sources: { primary: 'input:a', backup: 'input:b', extra: ['bars', 'input:a'], placeholder: 'media:slate.png' },
	status: { state: 'on-air' },
	switcher: { reachable: true, role: 'MANUAL', onAir: 'input:a', preview: 'input:b' },
	...over,
})

test('source refs: distinct, tile order, placeholder last', () => {
	assert.deepEqual(pipelineSourceRefs(pipe()), ['input:a', 'input:b', 'bars', 'media:slate.png'])
	assert.deepEqual(pipelineSourceRefs(undefined), [])
	assert.deepEqual(pipelineSourceRefs({ name: 'x' }), [])
})

test('tally: program, preview, role names resolve through sources, unreachable is dark', () => {
	const p = pipe()
	assert.equal(sourceTally(p, 'input:a'), 'program')
	assert.equal(sourceTally(p, 'input:b'), 'preview')
	assert.equal(sourceTally(p, 'bars'), null)
	assert.equal(sourceTally(p, 'primary'), 'program')
	assert.equal(sourceTally(p, 'backup'), 'preview')
	assert.equal(sourceTally({ ...p, switcher: { reachable: false } }, 'input:a'), null)
	assert.equal(sourceTally(undefined, 'input:a'), null)
	const slate = pipe({ sources: { primary: 'input:a' }, switcher: { reachable: true, onAir: 'slate' } })
	assert.equal(sourceTally(slate, 'placeholder'), 'program')
})

test('preview variable follows the switcher', () => {
	assert.equal(pipelinePreviewSource(pipe()), 'input:b')
	assert.equal(pipelinePreviewSource(pipe({ switcher: { reachable: false } })), '')
	assert.equal(pipelinePreviewSource(pipe({ switcher: { reachable: true, preview: null } })), '')
	assert.equal(pipelineValuesAll([pipe()])[pipelineVarId('main', 'preview')], 'input:b')
	assert.equal(pipelineDisconnectedValues(['main'])[pipelineVarId('main', 'preview')], '')
})

test('source choices: roles plus every configured ref', () => {
	const self = { pipelineNames: () => ['main'], pipeline: () => pipe() }
	assert.deepEqual(
		sourceChoices(self).map((c) => c.id),
		['primary', 'backup', 'placeholder', 'input:a', 'input:b', 'bars', 'media:slate.png'],
	)
})

test('preview, take and cut-to-source call the client', async () => {
	const calls = []
	const client = {
		pipelinePreview: async (...a) => calls.push(['preview', ...a]),
		pipelineTake: async (...a) => calls.push(['take', ...a]),
		pipelineCut: async (...a) => calls.push(['cut', ...a]),
	}
	const self = {
		pipelineNames: () => ['main'],
		pipeline: () => pipe(),
		client: () => client,
		run: async (_l, fn) => fn(),
	}
	const a = switcherActions(self)
	await a.pipeline_preview.callback({ options: { pipeline: 'main', source: ' input:b ' } })
	await a.pipeline_take.callback({ options: { pipeline: 'main' } })
	await a.pipeline_cut_source.callback({ options: { pipeline: 'main', source: 'bars' } })
	assert.deepEqual(calls, [
		['preview', 'main', 'input:b'],
		['take', 'main'],
		['cut', 'main', 'bars'],
	])
	assert.equal(a.pipeline_preview.options[1].default, 'primary')
})

test('client posts preview and take to the console routes', async () => {
	const seen = []
	const realFetch = globalThis.fetch
	globalThis.fetch = async (url, init) => {
		seen.push([String(url), init.method, init.body])
		return new Response(JSON.stringify({ success: true, data: {}, error: null }), {
			status: 200,
			headers: { 'content-type': 'application/json' },
		})
	}
	try {
		const c = new C2CClient({ host: '127.0.0.1', port: 3020, apiKey: 'k'.repeat(32) })
		await c.pipelinePreview('main', 'input:b')
		await c.pipelineTake('main')
	} finally {
		globalThis.fetch = realFetch
	}
	assert.deepEqual(
		seen.map((s) => s.slice(0, 2)),
		[
			['http://127.0.0.1:3020/api/pipelines/main/preview', 'POST'],
			['http://127.0.0.1:3020/api/pipelines/main/take', 'POST'],
		],
	)
	assert.equal(seen[0][2], JSON.stringify({ source: 'input:b' }))
})
