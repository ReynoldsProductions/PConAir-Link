import { test } from 'node:test'
import assert from 'node:assert/strict'
import { autoReturnTarget, lockTarget, switcherActions } from '../dist/actions.js'
import { C2CError } from '../dist/api.js'

test('lock modes: on, off and toggle against the current lock', () => {
	assert.equal(lockTarget('on', true), true)
	assert.equal(lockTarget('off', true), false)
	assert.equal(lockTarget('toggle', false), true)
	assert.equal(lockTarget('toggle', true), false)
	assert.throws(
		() => lockTarget('x', false),
		(e) => e instanceof C2CError && e.status === 400,
	)
})

test('switcher actions call the client with the right arguments', async () => {
	const calls = []
	const rec =
		(name) =>
		async (...args) =>
			calls.push([name, ...args])
	const client = {
		pipelineCut: rec('cut'),
		pipelineSwap: rec('swap'),
		pipelineLock: rec('lock'),
		pipelineAutoReturn: rec('autoreturn'),
		pipelineEmergency: rec('emergency'),
	}
	const errors = []
	const self = {
		pipelineNames: () => ['main'],
		pipeline: () => ({
			name: 'main',
			failover: { autoReturn: 'after-stable' },
			switcher: { reachable: true, locked: true },
		}),
		client: () => client,
		run: async (_label, fn) => {
			try {
				await fn()
			} catch (err) {
				errors.push(err.message)
			}
		},
	}
	const a = switcherActions(self)
	await a.pipeline_cut.callback({ options: { pipeline: 'main', to: 'backup' } })
	await a.pipeline_cut.callback({ options: { pipeline: 'main', to: 'bogus' } })
	await a.pipeline_swap.callback({ options: { pipeline: 'main' } })
	await a.pipeline_lock.callback({ options: { pipeline: 'main', mode: 'toggle' } })
	await a.pipeline_lock.callback({ options: { pipeline: 'main', mode: 'on' } })
	await a.pipeline_auto_return.callback({ options: { pipeline: 'main', mode: 'toggle' } })
	await a.pipeline_auto_return.callback({ options: { pipeline: 'main', mode: 'on' } })
	await a.pipeline_emergency.callback({ options: { pipeline: 'main' } })
	assert.deepEqual(calls, [
		['cut', 'main', 'backup'],
		['swap', 'main'],
		['lock', 'main', false],
		['lock', 'main', true],
		['autoreturn', 'main', false],
		['autoreturn', 'main', true],
		['emergency', 'main'],
	])
	assert.deepEqual(errors, ['unknown cut target: bogus'])
})

test('auto-return modes: on, off and toggle against the current setting', () => {
	assert.equal(autoReturnTarget('on', true), true)
	assert.equal(autoReturnTarget('off', true), false)
	assert.equal(autoReturnTarget('toggle', false), true)
	assert.equal(autoReturnTarget('toggle', true), false)
	assert.throws(() => autoReturnTarget('x', false), /unknown auto-return mode/)
})
