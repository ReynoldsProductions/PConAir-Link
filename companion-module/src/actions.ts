import type { CompanionActionDefinitions, DropdownChoice } from '@companion-module/base'
import type ModuleInstance from './main.js'
import { C2CError, OUTPUT_SLOTS, type OutputSlot, type PipelineView } from './api.js'
import { pipelineRecording } from './state.js'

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

export { ALL }
