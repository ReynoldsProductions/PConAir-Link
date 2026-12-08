import type { CompanionActionDefinitions, DropdownChoice } from '@companion-module/base'
import type ModuleInstance from './main.js'
import { C2CError, CUE_ID_RE, CUT_TARGETS, OUTPUT_SLOTS, type OutputSlot, type PipelineView } from './api.js'
import {
	pipelineAutoReturn,
	pipelineLocked,
	pipelineRecording,
	pipelineSourceRefs,
	scheduleCueChoices,
} from './state.js'

const ALL = '__all__'

export type ActionsSchema = {
	record_start: { options: { input: string; clip: string } }
	record_stop: { options: { input: string } }
	record_toggle: { options: { input: string; clip: string } }
	set_shoot: { options: { shoot: string } }
	set_clip: { options: { input: string; clip: string } }
	set_next_take: { options: { input: string; take: string } }
	reset_take: { options: { input: string } }
	pipeline_start: { options: { pipeline: string } }
	pipeline_stop: { options: { pipeline: string; force: boolean } }
	pipeline_toggle: { options: { pipeline: string; force: boolean } }
	output_start: { options: { pipeline: string; slot: string } }
	output_stop: { options: { pipeline: string; slot: string } }
	output_toggle: { options: { pipeline: string; slot: string } }
	pipeline_record_start: { options: { pipeline: string } }
	pipeline_record_stop: { options: { pipeline: string } }
	pipeline_record_toggle: { options: { pipeline: string } }
	pipeline_cut: { options: { pipeline: string; to: string } }
	pipeline_swap: { options: { pipeline: string } }
	pipeline_lock: { options: { pipeline: string; mode: string } }
	pipeline_auto_return: { options: { pipeline: string; mode: string } }
	pipeline_emergency: { options: { pipeline: string } }
	pipeline_preview: { options: { pipeline: string; source: string } }
	pipeline_take: { options: { pipeline: string } }
	pipeline_cut_source: { options: { pipeline: string; source: string } }
	schedule_run: { options: { pipeline: string; cue: string } }
	schedule_abort: { options: { pipeline: string } }
	refresh: { options: Record<string, never> }
}

// Looks a pipeline up in the last polled status; actions that toggle need its current state.
function knownPipeline(self: ModuleInstance, name: string): PipelineView {
	const p = self.pipeline(name)
	if (!p) throw new C2CError(`unknown pipeline: ${name}`, 404)
	return p
}

function slotOf(value: string): OutputSlot {
	if ((OUTPUT_SLOTS as readonly string[]).includes(value)) return value as OutputSlot
	throw new C2CError(`unknown output slot: ${value}`, 400)
}

export function inputChoices(names: readonly string[], withAll: boolean): DropdownChoice<string>[] {
	const choices = names.map((n) => ({ id: n, label: n }))
	return withAll ? [{ id: ALL, label: 'All inputs' }, ...choices] : choices
}

export function UpdateActions(self: ModuleInstance): void {
	const names = self.inputNames()
	const first = names[0] ?? 'cam1'
	const inputField = (withAll: boolean) => ({
		id: 'input' as const,
		type: 'dropdown' as const,
		label: 'Input',
		choices: inputChoices(names, withAll),
		default: withAll ? ALL : first,
		allowCustom: true,
	})
	const clipField = {
		id: 'clip' as const,
		type: 'textinput' as const,
		label: 'Clip name (optional — blank keeps the current clip; variables allowed)',
		default: '',
		useVariables: true,
	}
	const targets = (input: string) => (input === ALL ? self.inputNames() : [input])

	const actions: CompanionActionDefinitions<ActionsSchema> = {
		record_start: {
			name: 'Start recording',
			description: 'Starts recording. The take number auto-increments; the file name comes from shoot/clip/take.',
			options: [inputField(true), { ...clipField, isVisibleExpression: `$(options:input) != '${ALL}'` }],
			callback: async ({ options }) =>
				self.run('start recording', async () => {
					if (options.input === ALL) return self.reportAll(await self.client().startAll())
					await self.client().start(options.input, options.clip.trim() || undefined)
				}),
		},
		record_stop: {
			name: 'Stop recording',
			options: [inputField(true)],
			callback: async ({ options }) =>
				self.run('stop recording', async () => {
					if (options.input === ALL) return self.reportAll(await self.client().stopAll())
					await self.client().stop(options.input)
				}),
		},
		record_toggle: {
			name: 'Toggle recording',
			options: [inputField(false), clipField],
			callback: async ({ options }) =>
				self.run('toggle recording', async () => {
					await self.client().toggle(options.input, options.clip.trim() || undefined)
				}),
		},
		set_shoot: {
			name: 'Set shoot (project folder)',
			description:
				'Recordings go to <shoot>/<input>/. Refused while anything is recording. Starting a new shoot clears the console list.',
			options: [
				{
					id: 'shoot',
					type: 'textinput',
					label: 'Shoot name (variables allowed, e.g. $(internal:date_y)-$(internal:date_m)-$(internal:date_d)_Promo)',
					default: '',
					useVariables: true,
				},
			],
			callback: async ({ options }) =>
				self.run('set shoot', async () => {
					await self.client().setShoot(options.shoot)
				}),
		},
		set_clip: {
			name: 'Set clip name',
			options: [inputField(true), { ...clipField, label: 'Clip name (variables allowed)' }],
			callback: async ({ options }) =>
				self.run('set clip', async () => {
					await Promise.all(targets(options.input).map(async (n) => self.client().setClip(n, options.clip)))
				}),
		},
		set_next_take: {
			name: 'Set next take number',
			options: [
				inputField(true),
				{
					id: 'take',
					type: 'textinput',
					label: 'Next take number (1-999, variables allowed)',
					default: '1',
					useVariables: true,
				},
			],
			callback: async ({ options }) =>
				self.run('set next take', async () => {
					const next = Number.parseInt(String(options.take).replace(/^T/i, ''), 10)
					await Promise.all(targets(options.input).map(async (n) => self.client().setNextTake(n, next)))
				}),
		},
		reset_take: {
			name: 'Reset take to T001',
			options: [inputField(true)],
			callback: async ({ options }) =>
				self.run('reset take', async () => {
					await Promise.all(targets(options.input).map(async (n) => self.client().setNextTake(n, 1)))
				}),
		},
		...pipelineActions(self),
		...switcherActions(self),
		...scheduleActions(self),
		refresh: {
			name: 'Refresh status now',
			options: [],
			callback: async () => self.poll(),
		},
	}
	self.setActionDefinitions(actions)
}

function pipelineField(names: readonly string[]) {
	return {
		id: 'pipeline' as const,
		type: 'dropdown' as const,
		label: 'Pipeline',
		choices: names.map((n) => ({ id: n, label: n })),
		default: names[0] ?? '',
		allowCustom: true,
	}
}

const slotField = {
	id: 'slot' as const,
	type: 'dropdown' as const,
	label: 'Output slot',
	choices: [
		{ id: 'primary', label: 'Primary' },
		{ id: 'secondary', label: 'Secondary' },
	],
	default: 'primary',
}

const forceField = {
	id: 'force' as const,
	type: 'checkbox' as const,
	label: 'Force stop (also stops pipelines that use this one as a source)',
	default: false,
}

// Pipeline start/stop/toggle, output slot start/stop/toggle and program recording. Ids are new; existing ids are unchanged.
export type PipelineActionsSchema = Pick<
	ActionsSchema,
	| 'pipeline_start'
	| 'pipeline_stop'
	| 'pipeline_toggle'
	| 'output_start'
	| 'output_stop'
	| 'output_toggle'
	| 'pipeline_record_start'
	| 'pipeline_record_stop'
	| 'pipeline_record_toggle'
>

export function pipelineActions(self: ModuleInstance): CompanionActionDefinitions<PipelineActionsSchema> {
	const pipeField = pipelineField(self.pipelineNames())
	const stopOptions = [pipeField, forceField]
	return {
		pipeline_start: {
			name: 'Start pipeline (on air)',
			options: [pipeField],
			callback: async ({ options }) =>
				self.run('start pipeline', async () => {
					await self.client().pipelineStart(options.pipeline)
				}),
		},
		pipeline_stop: {
			name: 'Stop pipeline (off air)',
			options: stopOptions,
			callback: async ({ options }) =>
				self.run('stop pipeline', async () => {
					await self.client().pipelineStop(options.pipeline, options.force)
				}),
		},
		pipeline_toggle: {
			name: 'Toggle pipeline (on air / off air)',
			options: stopOptions,
			callback: async ({ options }) =>
				self.run('toggle pipeline', async () => {
					if (knownPipeline(self, options.pipeline).enabled) {
						await self.client().pipelineStop(options.pipeline, options.force)
					} else {
						await self.client().pipelineStart(options.pipeline)
					}
				}),
		},
		output_start: {
			name: 'Start output slot',
			options: [pipeField, slotField],
			callback: async ({ options }) =>
				self.run('start output', async () => {
					await self.client().outputStart(options.pipeline, slotOf(options.slot))
				}),
		},
		output_stop: {
			name: 'Stop output slot',
			options: [pipeField, slotField],
			callback: async ({ options }) =>
				self.run('stop output', async () => {
					await self.client().outputStop(options.pipeline, slotOf(options.slot))
				}),
		},
		output_toggle: {
			name: 'Toggle output slot',
			options: [pipeField, slotField],
			callback: async ({ options }) =>
				self.run('toggle output', async () => {
					const slot = slotOf(options.slot)
					if (knownPipeline(self, options.pipeline).outputs?.[slot]?.enabled) {
						await self.client().outputStop(options.pipeline, slot)
					} else {
						await self.client().outputStart(options.pipeline, slot)
					}
				}),
		},
		pipeline_record_start: {
			name: 'Start program recording',
			options: [pipeField],
			callback: async ({ options }) =>
				self.run('start program recording', async () => {
					await self.client().pipelineRecordStart(options.pipeline)
				}),
		},
		pipeline_record_stop: {
			name: 'Stop program recording',
			options: [pipeField],
			callback: async ({ options }) =>
				self.run('stop program recording', async () => {
					await self.client().pipelineRecordStop(options.pipeline)
				}),
		},
		pipeline_record_toggle: {
			name: 'Toggle program recording',
			options: [pipeField],
			callback: async ({ options }) =>
				self.run('toggle program recording', async () => {
					if (pipelineRecording(knownPipeline(self, options.pipeline))) {
						await self.client().pipelineRecordStop(options.pipeline)
					} else {
						await self.client().pipelineRecordStart(options.pipeline)
					}
				}),
		},
	}
}

export type SwitcherActionsSchema = Pick<
	ActionsSchema,
	| 'pipeline_cut'
	| 'pipeline_swap'
	| 'pipeline_lock'
	| 'pipeline_auto_return'
	| 'pipeline_emergency'
	| 'pipeline_preview'
	| 'pipeline_take'
	| 'pipeline_cut_source'
>

function sourceField(self: ModuleInstance) {
	const choices = sourceChoices(self)
	return {
		id: 'source' as const,
		type: 'dropdown' as const,
		label: 'Source',
		choices,
		default: choices[0]?.id ?? 'primary',
		allowCustom: true,
	}
}

export function lockTarget(mode: string, currentlyLocked: boolean): boolean {
	if (mode === 'on') return true
	if (mode === 'off') return false
	if (mode === 'toggle') return !currentlyLocked
	throw new C2CError(`unknown lock mode: ${mode}`, 400)
}

export function autoReturnTarget(mode: string, currentlyOn: boolean): boolean {
	if (mode === 'on') return true
	if (mode === 'off') return false
	if (mode === 'toggle') return !currentlyOn
	throw new C2CError(`unknown auto-return mode: ${mode}`, 400)
}

// Switcher controls for encode pipelines. New ids only; the console checks the pipeline is on air.
export function switcherActions(self: ModuleInstance): CompanionActionDefinitions<SwitcherActionsSchema> {
	const pipeField = pipelineField(self.pipelineNames())
	return {
		pipeline_cut: {
			name: 'Cut pipeline to primary / backup / placeholder',
			options: [
				pipeField,
				{
					id: 'to',
					type: 'dropdown',
					label: 'Cut to',
					choices: CUT_TARGETS.map((t) => ({ id: t, label: t[0].toUpperCase() + t.slice(1) })),
					default: 'primary',
				},
			],
			callback: async ({ options }) =>
				self.run('cut pipeline', async () => {
					if (!(CUT_TARGETS as readonly string[]).includes(options.to))
						throw new C2CError(`unknown cut target: ${options.to}`, 400)
					await self.client().pipelineCut(options.pipeline, options.to)
				}),
		},
		pipeline_swap: {
			name: 'Swap pipeline primary and backup roles (no cut)',
			options: [pipeField],
			callback: async ({ options }) =>
				self.run('swap pipeline', async () => {
					await self.client().pipelineSwap(options.pipeline)
				}),
		},
		pipeline_lock: {
			name: 'Lock / unlock automatic failover',
			options: [
				pipeField,
				{
					id: 'mode',
					type: 'dropdown',
					label: 'Failover lock',
					choices: [
						{ id: 'on', label: 'Lock (no automatic cuts)' },
						{ id: 'off', label: 'Unlock' },
						{ id: 'toggle', label: 'Toggle' },
					],
					default: 'toggle',
				},
			],
			callback: async ({ options }) =>
				self.run('lock pipeline', async () => {
					const locked = lockTarget(options.mode, pipelineLocked(self.pipeline(options.pipeline)))
					await self.client().pipelineLock(options.pipeline, locked)
				}),
		},
		pipeline_auto_return: {
			name: 'Pipeline: auto-return to primary on / off / toggle',
			description:
				'On: return to primary automatically once it has recovered. Off: the backup stays on air until you cut back. Applied live.',
			options: [
				pipeField,
				{
					id: 'mode',
					type: 'dropdown',
					label: 'Auto-return',
					choices: [
						{ id: 'on', label: 'On' },
						{ id: 'off', label: 'Off (manual)' },
						{ id: 'toggle', label: 'Toggle' },
					],
					default: 'toggle',
				},
			],
			callback: async ({ options }) =>
				self.run('auto-return', async () => {
					const enabled = autoReturnTarget(options.mode, pipelineAutoReturn(self.pipeline(options.pipeline)))
					await self.client().pipelineAutoReturn(options.pipeline, enabled)
				}),
		},
		pipeline_preview: {
			name: 'Preview source (master control)',
			description:
				'Puts a source on preview (PVW). Use "Take" to put it on air. Source: primary / backup / placeholder or a source ref such as input:cam2.',
			options: [pipeField, sourceField(self)],
			callback: async ({ options }) =>
				self.run('preview source', async () => {
					await self.client().pipelinePreview(options.pipeline, options.source.trim())
				}),
		},
		pipeline_take: {
			name: 'Take preview to air (master control)',
			options: [pipeField],
			callback: async ({ options }) =>
				self.run('take', async () => {
					await self.client().pipelineTake(options.pipeline)
				}),
		},
		pipeline_cut_source: {
			name: 'Cut to source (hot cut, no preview)',
			description:
				'Cuts straight to a source. Source: primary / backup / placeholder or a source ref such as input:cam2.',
			options: [pipeField, sourceField(self)],
			callback: async ({ options }) =>
				self.run('cut to source', async () => {
					await self.client().pipelineCut(options.pipeline, options.source.trim())
				}),
		},
		pipeline_emergency: {
			name: 'EMERGENCY: cut pipeline to placeholder',
			options: [pipeField],
			callback: async ({ options }) =>
				self.run('emergency cut', async () => {
					await self.client().pipelineEmergency(options.pipeline)
				}),
		},
	}
}

export type ScheduleActionsSchema = Pick<ActionsSchema, 'schedule_run' | 'schedule_abort'>

// A cue id from an option value, checked against the console's id rule before it goes into a URL path.
export function cueIdOf(value: string): string {
	const id = String(value ?? '').trim()
	if (!CUE_ID_RE.test(id)) throw new C2CError(`invalid cue id: ${id || '(empty)'}`, 400)
	return id
}

// Scheduled playout: run a cue now, abort the running cue. The cue dropdown is offered from the polled schedules
// (allowCustom, so an id can also be typed); the console answers 404 for an unknown cue and 409 if one is running.
export function scheduleActions(self: ModuleInstance): CompanionActionDefinitions<ScheduleActionsSchema> {
	const pipeField = pipelineField(self.pipelineNames())
	const cueChoices = scheduleCueChoices(self.schedules())
	const cueField = {
		id: 'cue' as const,
		type: 'dropdown' as const,
		label: 'Cue id (pick from the polled schedules, or type one)',
		choices: cueChoices,
		default: cueChoices[0]?.id ?? '',
		allowCustom: true,
	}
	return {
		schedule_run: {
			name: 'Run schedule cue now',
			description: 'Runs one cue of the pipeline schedule immediately. Refused while another cue is running.',
			options: [pipeField, cueField],
			callback: async ({ options }) =>
				self.run('run schedule cue', async () => {
					await self.client().scheduleRun(options.pipeline, cueIdOf(options.cue))
				}),
		},
		schedule_abort: {
			name: 'Abort running schedule cue',
			description: 'Cancels the running cue; the pipeline returns as the cue end mode says.',
			options: [pipeField],
			callback: async ({ options }) =>
				self.run('abort schedule cue', async () => {
					await self.client().scheduleAbort(options.pipeline)
				}),
		},
	}
}

// Source dropdown for master control: the three roles plus every source ref configured on any pipeline.
export function sourceChoices(self: ModuleInstance): DropdownChoice<string>[] {
	const refs = new Set(self.pipelineNames().flatMap((n) => pipelineSourceRefs(self.pipeline(n))))
	return [...CUT_TARGETS, ...refs].map((r) => ({ id: r, label: r }))
}

export { ALL }
