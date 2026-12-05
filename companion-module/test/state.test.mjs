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

const pipe = (name, status, extra = {}) => ({
	name,
	label: name,
	enabled: true,
	outputs: { primary: { enabled: true }, secondary: { enabled: false } },
	status: { state: 'on-air', slots: {}, recording: null, ...status },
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
	])
		assert.ok(defs[k], k)
	assert.equal(Object.keys(defs).length, 7)
})

test('pipeline values: on air, slot states and recording', () => {
	const v = pipelineValuesAll([
		pipe('main', {
			state: 'on-air',
			role: 'BACKUP',
			slots: { primary: { state: 'live' }, secondary: { state: 'retrying' } },
			recording: { take: 4 },
		}),
		pipe('fb', { state: 'stopped' }, { enabled: false, outputs: {} }),
	])
	assert.equal(v.pgm_main_state, 'on-air')
	assert.equal(v.pgm_main_role, 'BACKUP')
	assert.equal(v.pgm_main_onair, true)
	assert.equal(v.pgm_main_rec, true)
	assert.equal(v.pgm_main_rec_take, 'T004')
	assert.equal(v.pgm_main_out1_state, 'live')
	assert.equal(v.pgm_main_out2_state, 'retrying')
	assert.equal(v.pgm_fb_state, 'stopped')
	assert.equal(v.pgm_fb_onair, false)
	assert.equal(v.pgm_fb_rec, false)
	assert.equal(v.pgm_fb_rec_take, '')
	assert.equal(v.pgm_fb_out1_state, 'off')
	assert.equal(v.pgm_fb_out2_state, 'off')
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
	assert.equal(v.pgm_main_onair, false)
	assert.equal(v.pgm_main_rec, false)
})
