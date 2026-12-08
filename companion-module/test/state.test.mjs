import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
	variableDefinitions,
	variableValues,
	disconnectedValues,
	formatDuration,
	formatTake,
	varId,
	pipelineVarId,
	pipelineVariableDefinitions,
	pipelineValuesAll,
	pipelineDisconnectedValues,
	pipelineRole,
	pipelineOnAirSource,
	pipelineRecording,
	pipelineFailoverActive,
	pipelineLocked,
} from '../dist/state.js'

const status = {
	shoot: '2026-11-24_Promo',
	clearedAt: null,
	inputs: [
		{
			name: 'cam1',
			label: 'FX2 A',
			port: 8897,
			enabled: true,
			signal: 'live',
			relay: { state: 'connected' },
			video: { codec: 'H264', width: 3840, height: 2160, fps: 59.94 },
			bitrateBps: 40023800,
			clip: 'interview',
			nextTake: 3,
			nextFile: '2026-11-24_Promo/cam1/interview_T003_<time>.ts',
			recording: {
				id: 'r',
				state: 'recording',
				take: 2,
				startTime: 'x',
				elapsedMs: 83500,
				recordBytes: 1,
				outputFilePath: '2026-11-24_Promo/cam1/interview_T002_x.ts',
			},
		},
		{
			name: 'cam-2',
			label: '',
			port: 8898,
			enabled: true,
			signal: 'none',
			relay: { state: 'waiting' },
			video: null,
			bitrateBps: 0,
			clip: 'untitled',
			nextTake: 1,
			nextFile: 'x',
			recording: null,
		},
	],
}

test('formatting helpers', () => {
	assert.equal(formatDuration(83500), '00:01:23')
	assert.equal(formatDuration(-1), '00:00:00')
	assert.equal(formatTake(7), 'T007')
	assert.equal(formatTake(null), '')
	assert.equal(varId('cam-2', 'clip'), 'cam_2_clip')
})

test('definitions include globals and every per-input variable', () => {
	const defs = variableDefinitions(['cam1', 'cam-2'])
	for (const k of ['connected', 'shoot', 'recording_count', 'cam1_rec_time', 'cam1_button_line', 'cam_2_next_file'])
		assert.ok(defs[k], k)
})

test('values map recording and idle inputs', () => {
	const v = variableValues(status)
	assert.equal(v.shoot, '2026-11-24_Promo')
	assert.equal(v.recording_count, 1)
	assert.equal(v.any_recording, true)
	assert.equal(v.cam1_recording, true)
	assert.equal(v.cam1_rec_time, '00:01:23')
	assert.equal(v.cam1_rec_take, 'T002')
	assert.equal(v.cam1_button_line, '● T002 00:01:23')
	assert.equal(v.cam1_next_take, 'T003')
	assert.equal(v.cam1_resolution, '3840x2160')
	assert.equal(v.cam1_bitrate_mbps, 40)
	assert.equal(v.cam_2_label, 'cam-2')
	assert.equal(v.cam_2_recording, false)
	assert.equal(v.cam_2_button_line, 'next T001')
	assert.equal(v.cam_2_resolution, '')
})

test('disconnected values flag connection and unknown signal', () => {
	assert.deepEqual(disconnectedValues(['cam1']), { connected: false, cam1_signal: 'unknown', cam1_relay: 'unknown' })
})

// Shape of GET /api/pipelines -> pipeline.recording (console recordingStatus({kind:'pgm'})).
const programRecording = (over = {}) => ({
	kind: 'pgm',
	name: 'main',
	stream: 'pgm-main',
	clip: 'interview',
	nextTake: 3,
	nextFile: 'x',
	recording: {
		id: 'r1',
		state: 'recording',
		take: 2,
		startTime: '2026-12-05T10:00:00Z',
		elapsedMs: 83500,
		recordBytes: 1,
		outputFilePath: 'show/pgm-main/interview_T002_x.ts',
	},
	...over,
})

const pipe = (name, status = {}, extra = {}) => ({
	name,
	label: name,
	enabled: true,
	sources: { primary: 'input:cam1' },
	outputs: { primary: { enabled: true }, secondary: { enabled: false } },
	recording: null,
	status: { state: 'on-air', slots: {}, ...status },
	...extra,
})

test('pipeline variable ids are pgm_<sanitised name>_<suffix>', () => {
	assert.equal(pipelineVarId('main', 'state'), 'pgm_main_state')
	assert.equal(pipelineVarId('main-2', 'out1_state'), 'pgm_main_2_out1_state')
	const defs = pipelineVariableDefinitions(['main-2'])
	for (const k of [
		'pgm_main_2_state',
		'pgm_main_2_role',
		'pgm_main_2_onair',
		'pgm_main_2_rec',
		'pgm_main_2_rec_take',
		'pgm_main_2_out1_state',
		'pgm_main_2_out2_state',
		'pgm_main_2_auto_return',
	])
		assert.ok(defs[k], k)
	assert.equal(Object.keys(defs).length, 12)
	for (const k of ['pgm_main_2_sched_running', 'pgm_main_2_sched_next', 'pgm_main_2_sched_next_at'])
		assert.ok(defs[k], k)
})

test('main-2 and main_2 share one variable name (documented collision)', () => {
	assert.equal(pipelineVarId('main-2', 'state'), pipelineVarId('main_2', 'state'))
})

test('pipeline values: on air, slots and program recording from the real shape', () => {
	const v = pipelineValuesAll([
		pipe(
			'main',
			{
				state: 'on-air',
				role: 'BACKUP',
				onAir: 'input:cam2',
				slots: { primary: { state: 'live' }, secondary: { state: 'retrying' } },
			},
			{ recording: programRecording() },
		),
		pipe('fb', { state: 'stopped' }, { enabled: false, outputs: {}, sources: { primary: 'input:cam3' } }),
	])
	assert.equal(v.pgm_main_state, 'on-air')
	assert.equal(v.pgm_main_role, 'BACKUP')
	assert.equal(v.pgm_main_onair, 'input:cam2')
	assert.equal(v.pgm_main_rec, true)
	assert.equal(v.pgm_main_rec_take, 'T002')
	assert.equal(v.pgm_main_out1_state, 'live')
	assert.equal(v.pgm_main_out2_state, 'retrying')
	assert.equal(v.pgm_fb_state, 'stopped')
	assert.equal(v.pgm_fb_onair, '')
	assert.equal(v.pgm_fb_rec, false)
	assert.equal(v.pgm_fb_rec_take, '')
	assert.equal(v.pgm_fb_out1_state, 'off')
	assert.equal(v.pgm_fb_out2_state, 'off')
})

test('recording is false and take empty when OME is down (recording null) or idle', () => {
	assert.equal(pipelineRecording(pipe('a', {}, { recording: null })), false)
	assert.equal(pipelineRecording(pipe('a', {}, { recording: programRecording({ recording: null }) })), false)
	assert.equal(pipelineRecording(undefined), false)
	const v = pipelineValuesAll([pipe('a', {}, { recording: programRecording({ recording: null }) })])
	assert.equal(v.pgm_a_rec, false)
	assert.equal(v.pgm_a_rec_take, '')
})

test('on-air source: switcher report, then primary source while on air, empty when off', () => {
	assert.equal(pipelineOnAirSource(pipe('a', { state: 'on-air', onAir: 'pgm:main' })), 'pgm:main')
	assert.equal(pipelineOnAirSource(pipe('a', { state: 'on-air' })), 'input:cam1')
	assert.equal(pipelineOnAirSource(pipe('a', { state: 'stopped' })), '')
})

test('role falls back to state when the switcher does not report one', () => {
	assert.equal(pipelineRole(pipe('a', { state: 'on-air' })), 'PRIMARY')
	assert.equal(pipelineRole(pipe('a', { state: 'stopped' })), 'OFF')
	assert.equal(pipelineRole(pipe('a', { state: 'on-air', role: 'PLACEHOLDER' })), 'PLACEHOLDER')
	assert.equal(pipelineRole(pipe('a', { state: 'on-air', role: 'bogus' })), 'PRIMARY')
})

test('disconnected pipeline values mark everything unknown or off', () => {
	const v = pipelineDisconnectedValues(['main'])
	assert.equal(v.pgm_main_state, 'unknown')
	assert.equal(v.pgm_main_out2_state, 'unknown')
	assert.equal(v.pgm_main_onair, '')
	assert.equal(v.pgm_main_rec, false)
})

test('role, on-air source, failover and lock come from the console-merged switcher status', () => {
	const sw = (over = {}) => ({
		reachable: true,
		role: 'BACKUP',
		onAir: 'input:cam2',
		failoverActive: true,
		locked: true,
		...over,
	})
	const p = pipe('main', { role: 'PRIMARY' }, { switcher: sw() })
	assert.equal(pipelineRole(p), 'BACKUP')
	assert.equal(pipelineOnAirSource(p), 'input:cam2')
	assert.equal(pipelineFailoverActive(p), true)
	assert.equal(pipelineLocked(p), true)
	assert.equal(pipelineValuesAll([p]).pgm_main_role, 'BACKUP')
	const down = pipe('main', { role: 'PRIMARY' }, { switcher: { reachable: false } })
	assert.equal(pipelineRole(down), 'OFF')
	assert.equal(pipelineFailoverActive(down), false)
	assert.equal(pipelineLocked(down), false)
	assert.equal(pipelineFailoverActive(undefined), false)
	assert.equal(pipelineRole(pipe('main', {}, { switcher: sw({ role: 'bogus' }) })), 'PRIMARY')
	assert.equal(pipelineOnAirSource(pipe('main', {}, { switcher: sw({ onAir: null }) })), 'input:cam1')
})
