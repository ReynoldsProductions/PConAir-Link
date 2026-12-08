import { combineRgb, type CompanionFeedbackDefinitions, type CompanionInputFieldDropdown } from '@companion-module/base'
import type ModuleInstance from './main.js'
import { inputChoices, sourceChoices, ALL } from './actions.js'
import {
	pipelineFailoverActive,
	pipelineAutoReturn,
	pipelineLocked,
	pipelineRecording,
	pipelineRole,
	pipelineSlotState,
	scheduleCueChoices,
	scheduleRunningCue,
	sourceTally,
} from './state.js'

export type FeedbacksSchema = {
	recording: { type: 'boolean'; options: { input: string } }
	signal: { type: 'boolean'; options: { input: string; state: string } }
	connected: { type: 'boolean'; options: Record<string, never> }
	pipeline_onair: { type: 'boolean'; options: { pipeline: string } }
	pipeline_role: { type: 'advanced'; options: { pipeline: string } }
	pipeline_slot: { type: 'advanced'; options: { pipeline: string; slot: string } }
	pipeline_recording: { type: 'boolean'; options: { pipeline: string } }
	pipeline_failover: { type: 'boolean'; options: { pipeline: string } }
	pipeline_locked: { type: 'boolean'; options: { pipeline: string } }
	pipeline_auto_return: { type: 'boolean'; options: { pipeline: string } }
	pipeline_source_tally: { type: 'boolean'; options: { pipeline: string; source: string; state: string } }
	schedule_running: { type: 'boolean'; options: { pipeline: string; cue: string } }
}

export const RED = combineRgb(204, 0, 0)
export const GREEN = combineRgb(0, 153, 51)
export const AMBER = combineRgb(204, 136, 0)
export const BLUE = combineRgb(0, 102, 204)
export const GREY = combineRgb(51, 51, 51)
export const WHITE = combineRgb(255, 255, 255)
export const BLACK = combineRgb(0, 0, 0)

// On-air role colours (docs/PIPELINES_API.md). PLACEHOLDER flashing is not done here: Companion has no
// built-in flash for advanced feedbacks, so it shows as solid red.
export const ROLE_COLOURS: Readonly<Record<string, number>> = {
	PRIMARY: GREEN,
	BACKUP: AMBER,
	PLACEHOLDER: RED,
	MANUAL: BLUE,
	OFF: GREY,
}

// Output slot colours: live green, retrying amber, error / source-missing red; anything else unstyled.
export const SLOT_COLOURS: Readonly<Record<string, number>> = {
	live: GREEN,
	retrying: AMBER,
	error: RED,
	'source-missing': RED,
}

const slotChoices = [
	{ id: 'primary', label: 'Primary' },
	{ id: 'secondary', label: 'Secondary' },
]

// Colour lookups, kept separate so they can be tested without Companion.
export const roleColour = (role: string): number | undefined => ROLE_COLOURS[role]
export const slotColour = (state: string): number | undefined => SLOT_COLOURS[state]

export function UpdateFeedbacks(self: ModuleInstance): void {
	const names = self.inputNames()
	const pipes = self.pipelineNames().map((n) => ({ id: n, label: n }))
	const pipeField = {
		id: 'pipeline' as const,
		type: 'dropdown' as const,
		label: 'Pipeline',
		choices: pipes,
		default: pipes[0]?.id ?? '',
		allowCustom: true,
	}
	const feedbacks: CompanionFeedbackDefinitions<FeedbacksSchema> = {
		recording: {
			type: 'boolean',
			name: 'Recording (tally)',
			description: 'True while the input (or any input) is recording.',
			defaultStyle: { bgcolor: RED, color: WHITE },
			options: [
				{
					id: 'input',
					type: 'dropdown',
					label: 'Input',
					choices: [{ id: ALL, label: 'Any input' }, ...inputChoices(names, false)],
					default: names[0] ?? ALL,
					allowCustom: true,
				},
			],
			callback: ({ options }) => {
				const inputs = self.status()?.inputs ?? []
				return options.input === ALL
					? inputs.some((i) => i.recording)
					: Boolean(inputs.find((i) => i.name === options.input)?.recording)
			},
		},
		signal: {
			type: 'boolean',
			name: 'Signal state',
			options: [
				{
					id: 'input',
					type: 'dropdown',
					label: 'Input',
					choices: inputChoices(names, false),
					default: names[0] ?? 'cam1',
					allowCustom: true,
				},
				{
					id: 'state',
					type: 'dropdown',
					label: 'State',
					default: 'live',
					choices: [
						{ id: 'live', label: 'Live' },
						{ id: 'stalled', label: 'Stalled' },
						{ id: 'none', label: 'No signal' },
						{ id: 'unknown', label: 'Unknown' },
					],
				},
			],
			defaultStyle: { bgcolor: GREEN, color: WHITE },
			callback: ({ options }) =>
				(self.status()?.inputs.find((i) => i.name === options.input)?.signal ?? 'unknown') === options.state,
		},
		connected: {
			type: 'boolean',
			name: 'Console connected',
			options: [],
			defaultStyle: { bgcolor: GREEN, color: WHITE },
			callback: () => self.isConnected(),
		},
		pipeline_onair: {
			type: 'boolean',
			name: 'Pipeline on air',
			description: 'True while the pipeline is on air.',
			options: [pipeField],
			defaultStyle: { bgcolor: GREEN, color: WHITE },
			callback: ({ options }) => self.pipeline(options.pipeline)?.status.state === 'on-air',
		},
		pipeline_role: {
			type: 'advanced',
			name: 'Pipeline on-air role colour',
			affectedProperties: ['bgcolor', 'color'],
			description: 'Colour by on-air role: PRIMARY green, BACKUP amber, PLACEHOLDER red, MANUAL blue, OFF grey.',
			options: [pipeField],
			callback: ({ options }) => {
				const p = self.pipeline(options.pipeline)
				if (!p) return {}
				const bgcolor = roleColour(pipelineRole(p))
				return bgcolor === undefined ? {} : { bgcolor, color: WHITE }
			},
		},
		pipeline_slot: {
			type: 'advanced',
			name: 'Pipeline output slot state',
			affectedProperties: ['bgcolor', 'color'],
			description: 'Colour by output state: live green, retrying amber, error or source-missing red.',
			options: [
				pipeField,
				{
					id: 'slot',
					type: 'dropdown',
					label: 'Output slot',
					choices: slotChoices,
					default: 'primary',
				},
			],
			callback: ({ options }) => {
				const p = self.pipeline(options.pipeline)
				if (!p) return {}
				const bgcolor = slotColour(pipelineSlotState(p, options.slot === 'secondary' ? 'secondary' : 'primary'))
				return bgcolor === undefined ? {} : { bgcolor, color: WHITE }
			},
		},
		pipeline_recording: {
			type: 'boolean',
			name: 'Pipeline program recording',
			description: 'True while the pipeline program is being recorded.',
			options: [pipeField],
			defaultStyle: { bgcolor: RED, color: WHITE },
			callback: ({ options }) => pipelineRecording(self.pipeline(options.pipeline)),
		},
		pipeline_failover: {
			type: 'boolean',
			name: 'Pipeline failover active',
			description: 'True while the switcher has taken the pipeline off primary because a source failed.',
			options: [pipeField],
			defaultStyle: { bgcolor: AMBER, color: WHITE },
			callback: ({ options }) => pipelineFailoverActive(self.pipeline(options.pipeline)),
		},
		pipeline_locked: {
			type: 'boolean',
			name: 'Pipeline failover locked',
			description: 'True while automatic cuts are locked off for the pipeline.',
			options: [pipeField],
			defaultStyle: { bgcolor: BLUE, color: WHITE },
			callback: ({ options }) => pipelineLocked(self.pipeline(options.pipeline)),
		},
		pipeline_auto_return: {
			type: 'boolean',
			name: 'Pipeline auto-return to primary is on',
			description: 'True while the pipeline returns to primary automatically after it recovers.',
			options: [pipeField],
			defaultStyle: { bgcolor: GREEN, color: WHITE },
			callback: ({ options }) => pipelineAutoReturn(self.pipeline(options.pipeline)),
		},
		pipeline_source_tally: sourceTallyDefinition(self, pipeField),
		schedule_running: {
			type: 'boolean',
			name: 'Schedule cue running',
			description: 'True while a scheduled cue is running on the pipeline (only the chosen cue, or any cue).',
			options: [
				pipeField,
				{
					id: 'cue',
					type: 'dropdown',
					label: 'Cue',
					choices: [{ id: ALL, label: 'Any cue' }, ...scheduleCueChoices(self.schedules())],
					default: ALL,
					allowCustom: true,
				},
			],
			defaultStyle: { bgcolor: GREEN, color: WHITE },
			callback: ({ options }) => {
				const running = scheduleRunningCue(self.schedule(options.pipeline))
				return running !== null && (options.cue === ALL || running === options.cue)
			},
		},
	}
	self.setFeedbackDefinitions(feedbacks)
}

function sourceTallyDefinition(
	self: ModuleInstance,
	pipeField: CompanionInputFieldDropdown<'pipeline', string>,
): CompanionFeedbackDefinitions<FeedbacksSchema>['pipeline_source_tally'] {
	return {
		type: 'boolean',
		name: 'Source tally (PGM red / PVW green)',
		description: 'True while the source is on air (Program) or on preview (Preview) on this pipeline.',
		options: [
			pipeField,
			{
				id: 'source',
				type: 'dropdown',
				label: 'Source',
				choices: sourceChoices(self),
				default: sourceChoices(self)[0]?.id ?? 'primary',
				allowCustom: true,
			},
			{
				id: 'state',
				type: 'dropdown',
				label: 'Tally',
				choices: [
					{ id: 'program', label: 'Program (on air)' },
					{ id: 'preview', label: 'Preview' },
				],
				default: 'program',
			},
		],
		defaultStyle: { bgcolor: RED, color: WHITE },
		callback: ({ options }) => sourceTally(self.pipeline(options.pipeline), options.source) === options.state,
	}
}
