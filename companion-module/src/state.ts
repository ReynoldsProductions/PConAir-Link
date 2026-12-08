// Pure mapping from console status -> Companion variable definitions/values. No Companion imports,
// so it can be unit-tested directly.

import { OUTPUT_SLOTS, type ConsoleStatus, type InputStatus, type PipelineSchedule, type PipelineView } from './api.js'

export type VariableValues = Record<string, string | number | boolean | undefined>

export const ON_AIR_ROLES: readonly string[] = ['OFF', 'PRIMARY', 'BACKUP', 'PLACEHOLDER', 'MANUAL']

export const PER_PIPELINE_VARIABLES: ReadonlyArray<[suffix: string, name: string]> = [
	['state', 'state: stopped / starting / on-air / stopping / error / unknown'],
	['role', 'on-air role: PRIMARY / BACKUP / PLACEHOLDER / MANUAL / OFF'],
	['onair', 'on-air source ref (e.g. input:cam1), empty when off'],
	['preview', 'preview source ref (e.g. input:cam2), empty when none'],
	['rec', 'program recording (true/false)'],
	['rec_take', 'program recording take (T###)'],
	['out1_state', 'primary output state'],
	['out2_state', 'secondary output state'],
	['auto_return', 'auto-return to primary: on / off'],
	['sched_running', 'running schedule cue id (empty when none)'],
	['sched_next', 'next schedule cue label (empty when none)'],
	['sched_next_at', 'next schedule cue time (ISO instant from the console, empty when none)'],
]

export const PER_INPUT_VARIABLES: ReadonlyArray<[suffix: string, name: string]> = [
	['label', 'label'],
	['port', 'relay port (camera port)'],
	['signal', 'signal: live / stalled / none / unknown'],
	['relay', 'relay: waiting / connected / disabled'],
	['recording', 'recording (true/false)'],
	['rec_time', 'recording elapsed (hh:mm:ss)'],
	['button_line', 'button text: "● T002 00:01:23" while recording, else "next T003"'],
	['rec_take', 'take being recorded (T###)'],
	['rec_file', 'file being recorded'],
	['clip', 'clip name'],
	['next_take', 'next take (T###)'],
	['next_take_number', 'next take number'],
	['next_file', 'next file name'],
	['resolution', 'resolution (e.g. 1920x1080)'],
	['fps', 'frame rate'],
	['bitrate_mbps', 'bitrate (Mbps)'],
]

export function formatDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return '00:00:00'
	const s = Math.floor(ms / 1000)
	const pad = (n: number) => String(n).padStart(2, '0')
	return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`
}

export const formatTake = (n: number | null | undefined): string => (n ? `T${String(n).padStart(3, '0')}` : '')

// Variable ids must be simple; console input names are already [a-z0-9_-].
export const varId = (input: string, suffix: string): string => `${input.replace(/[^a-z0-9_]/gi, '_')}_${suffix}`

export function variableDefinitions(inputNames: readonly string[]): Record<string, { name: string }> {
	const defs: Record<string, { name: string }> = {
		connected: { name: 'Console connected (true/false)' },
		shoot: { name: 'Current shoot (folder)' },
		inputs: { name: 'Input names (comma separated)' },
		recording_count: { name: 'Number of inputs recording' },
		any_recording: { name: 'Any input recording (true/false)' },
		last_error: { name: 'Last action error' },
	}
	for (const name of inputNames) {
		for (const [suffix, label] of PER_INPUT_VARIABLES) defs[varId(name, suffix)] = { name: `${name}: ${label}` }
	}
	return defs
}

function inputValues(i: InputStatus): VariableValues {
	const rec = i.recording
	return {
		[varId(i.name, 'label')]: i.label || i.name,
		[varId(i.name, 'port')]: i.port,
		[varId(i.name, 'signal')]: i.signal,
		[varId(i.name, 'relay')]: i.relay?.state ?? 'unknown',
		[varId(i.name, 'recording')]: Boolean(rec),
		[varId(i.name, 'rec_time')]: rec ? formatDuration(rec.elapsedMs) : '',
		[varId(i.name, 'button_line')]: rec
			? `● ${formatTake(rec.take)} ${formatDuration(rec.elapsedMs)}`.replace('●  ', '● ')
			: `next ${formatTake(i.nextTake)}`,
		[varId(i.name, 'rec_take')]: rec ? formatTake(rec.take) : '',
		[varId(i.name, 'rec_file')]: rec?.outputFilePath ?? '',
		[varId(i.name, 'clip')]: i.clip,
		[varId(i.name, 'next_take')]: formatTake(i.nextTake),
		[varId(i.name, 'next_take_number')]: i.nextTake,
		[varId(i.name, 'next_file')]: i.nextFile,
		[varId(i.name, 'resolution')]: i.video ? `${i.video.width}x${i.video.height}` : '',
		[varId(i.name, 'fps')]: i.video ? Math.round(i.video.fps * 100) / 100 : '',
		[varId(i.name, 'bitrate_mbps')]: i.bitrateBps ? Math.round(i.bitrateBps / 1e5) / 10 : 0,
	}
}

export function variableValues(status: ConsoleStatus): VariableValues {
	const recording = status.inputs.filter((i) => i.recording)
	return Object.assign(
		{
			connected: true,
			shoot: status.shoot,
			inputs: status.inputs.map((i) => i.name).join(','),
			recording_count: recording.length,
			any_recording: recording.length > 0,
		},
		...status.inputs.map(inputValues),
	)
}

// Values to publish when the console can't be reached.
export function disconnectedValues(inputNames: readonly string[]): VariableValues {
	return Object.assign(
		{ connected: false },
		...inputNames.map((n) => ({ [varId(n, 'signal')]: 'unknown', [varId(n, 'relay')]: 'unknown' })),
	)
}

// ---- pipelines: pgm_<name>_<suffix> (name sanitised like input variables) ----

export const pipelineVarId = (name: string, suffix: string): string => `pgm_${varId(name, suffix)}`

export function pipelineVariableDefinitions(pipelineNames: readonly string[]): Record<string, { name: string }> {
	const defs: Record<string, { name: string }> = {}
	for (const name of pipelineNames) {
		for (const [suffix, label] of PER_PIPELINE_VARIABLES)
			defs[pipelineVarId(name, suffix)] = { name: `Pipeline ${name}: ${label}` }
	}
	return defs
}

// Role comes from the switcher status the console merges into the pipeline (encode pipelines); older
// consoles put it in status.role. Without either, an on-air passthrough is PRIMARY.
export function pipelineRole(p: PipelineView): string {
	if (p.switcher && !p.switcher.reachable) return 'OFF'
	const role = p.switcher ? p.switcher.role : p.status.role
	if (role && ON_AIR_ROLES.includes(role)) return role
	return p.status.state === 'on-air' ? 'PRIMARY' : 'OFF'
}

// True while the switcher reports that the pipeline is off primary because of a failure.
export const pipelineFailoverActive = (p: PipelineView | undefined): boolean =>
	Boolean(p?.switcher?.reachable && p.switcher.failoverActive)

export const pipelineLocked = (p: PipelineView | undefined): boolean =>
	Boolean(p?.switcher?.reachable && p.switcher.locked)

// Auto-return to primary is on only when the pipeline's failover.autoReturn is "after-stable" (default: manual).
export const pipelineAutoReturn = (p: PipelineView | undefined): boolean => p?.failover?.autoReturn === 'after-stable'

export const pipelineSlotState = (p: PipelineView, slot: (typeof OUTPUT_SLOTS)[number]): string =>
	p.status.slots?.[slot]?.state ?? 'off'

// The on-air source: the switcher's report, else the primary source while the pipeline is on air.
export function pipelineOnAirSource(p: PipelineView): string {
	if (p.status.state !== 'on-air') return ''
	return (p.switcher?.reachable ? p.switcher.onAir : null) || p.status.onAir || p.sources?.primary || ''
}

// Source refs an operator can preview / cut to on a pipeline, in tile order, without duplicates.
export function pipelineSourceRefs(p: PipelineView | undefined): string[] {
	const s = p?.sources
	if (!s) return []
	return [...new Set([s.primary, s.backup, ...(s.extra ?? []), s.placeholder].filter((r): r is string => Boolean(r)))]
}

// The preview source ref reported by the switcher, empty when none or the switcher is unreachable.
export const pipelinePreviewSource = (p: PipelineView): string =>
	p.switcher?.reachable ? (p.switcher.preview ?? '') : ''

// 'program' | 'preview' | null for one source (a ref, or a role name resolved through the pipeline's sources).
export function sourceTally(p: PipelineView | undefined, source: string): 'program' | 'preview' | null {
	if (!p?.switcher?.reachable) return null
	const ref = (p.sources as Record<string, string | undefined> | undefined)?.[source] ?? source
	const same = (r: string | null | undefined) =>
		Boolean(r) && (r === ref || (source === 'placeholder' && r === 'slate'))
	if (same(p.switcher.onAir)) return 'program'
	if (same(p.switcher.preview)) return 'preview'
	return null
}

// Recording and take mirror the input variables: take comes from the OME record object.
export function pipelineRecording(p: PipelineView | undefined): boolean {
	return Boolean(p?.recording?.recording)
}

function pipelineValues(p: PipelineView, schedule: PipelineSchedule | null | undefined): VariableValues {
	const rec = p.recording?.recording ?? null
	return {
		[pipelineVarId(p.name, 'state')]: p.status.state,
		[pipelineVarId(p.name, 'role')]: pipelineRole(p),
		[pipelineVarId(p.name, 'onair')]: pipelineOnAirSource(p),
		[pipelineVarId(p.name, 'preview')]: pipelinePreviewSource(p),
		[pipelineVarId(p.name, 'rec')]: pipelineRecording(p),
		[pipelineVarId(p.name, 'rec_take')]: rec ? formatTake(rec.take) : '',
		[pipelineVarId(p.name, 'out1_state')]: pipelineSlotState(p, 'primary'),
		[pipelineVarId(p.name, 'out2_state')]: pipelineSlotState(p, 'secondary'),
		[pipelineVarId(p.name, 'auto_return')]: pipelineAutoReturn(p) ? 'on' : 'off',
		[pipelineVarId(p.name, 'sched_running')]: scheduleRunningCue(schedule) ?? '',
		[pipelineVarId(p.name, 'sched_next')]: scheduleNextLabel(schedule),
		[pipelineVarId(p.name, 'sched_next_at')]: schedule?.next?.at ?? '',
	}
}

export function pipelineValuesAll(
	pipelines: readonly PipelineView[],
	schedules: Readonly<Record<string, PipelineSchedule | null>> = {},
): VariableValues {
	return Object.assign({}, ...pipelines.map((p) => pipelineValues(p, schedules[p.name])))
}

// Values to publish when the console can't be reached.
export function pipelineDisconnectedValues(pipelineNames: readonly string[]): VariableValues {
	return Object.assign(
		{},
		...pipelineNames.map((n) => ({
			[pipelineVarId(n, 'state')]: 'unknown',
			[pipelineVarId(n, 'role')]: 'unknown',
			[pipelineVarId(n, 'onair')]: '',
			[pipelineVarId(n, 'preview')]: '',
			[pipelineVarId(n, 'rec')]: false,
			[pipelineVarId(n, 'rec_take')]: '',
			[pipelineVarId(n, 'out1_state')]: 'unknown',
			[pipelineVarId(n, 'out2_state')]: 'unknown',
			[pipelineVarId(n, 'auto_return')]: 'unknown',
			[pipelineVarId(n, 'sched_running')]: '',
			[pipelineVarId(n, 'sched_next')]: '',
			[pipelineVarId(n, 'sched_next_at')]: '',
		})),
	)
}

// ---- scheduled playout: running cue, next cue label, and the cue choices for actions and feedbacks ----

export const scheduleRunningCue = (schedule: PipelineSchedule | null | undefined): string | null =>
	schedule?.running?.cueId ?? null

// The next cue's label (falls back to its id when the cue list does not carry it), empty when none is scheduled.
export function scheduleNextLabel(schedule: PipelineSchedule | null | undefined): string {
	const next = schedule?.next
	if (!next) return ''
	return schedule?.cues.find((c) => c.id === next.cueId)?.label || next.cueId
}

// Dropdown choices for a cue id across every polled pipeline; when two pipelines share an id the first wins.
export function scheduleCueChoices(
	schedules: Readonly<Record<string, PipelineSchedule | null>>,
): { id: string; label: string }[] {
	const seen = new Set<string>()
	const choices: { id: string; label: string }[] = []
	for (const [pipeline, schedule] of Object.entries(schedules)) {
		for (const cue of schedule?.cues ?? []) {
			if (seen.has(cue.id)) continue
			seen.add(cue.id)
			choices.push({ id: cue.id, label: `${pipeline}: ${cue.id} ${cue.label}`.trim() })
		}
	}
	return choices
}
