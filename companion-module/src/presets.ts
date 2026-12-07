import type { CompanionPresetDefinitions, CompanionPresetSection } from '@companion-module/base'
import type ModuleInstance from './main.js'
import type { ModuleSchema } from './main.js'
import { RED, GREEN, AMBER, BLUE, WHITE, BLACK } from './feedbacks.js'
import { ALL } from './actions.js'
import { varId, pipelineVarId, pipelineSourceRefs } from './state.js'

const GREY = 0x333333

export function UpdatePresets(self: ModuleInstance): void {
	const names = self.inputNames()
	const v = (id: string) => `$(${self.label}:${id})`
	const presets: CompanionPresetDefinitions<ModuleSchema> = {}

	for (const name of names) {
		presets[`rec_${name}`] = {
			type: 'simple',
			name: `${name}: record toggle with tally`,
			style: {
				text: `${name.toUpperCase()}\n${v(varId(name, 'clip'))}\n${v(varId(name, 'button_line'))}`,
				size: '14',
				color: WHITE,
				bgcolor: BLACK,
			},
			steps: [{ down: [{ actionId: 'record_toggle', options: { input: name, clip: '' } }], up: [] }],
			feedbacks: [
				{ feedbackId: 'signal', options: { input: name, state: 'none' }, style: { bgcolor: GREY, color: WHITE } },
				{ feedbackId: 'recording', options: { input: name }, style: { bgcolor: RED, color: WHITE } },
			],
		}
		presets[`sig_${name}`] = {
			type: 'simple',
			name: `${name}: signal / format`,
			style: {
				text: `${name}\n${v(varId(name, 'resolution'))}\n${v(varId(name, 'fps'))}p ${v(varId(name, 'bitrate_mbps'))}M`,
				size: '14',
				color: WHITE,
				bgcolor: BLACK,
			},
			steps: [],
			feedbacks: [
				{ feedbackId: 'signal', options: { input: name, state: 'live' }, style: { bgcolor: GREEN, color: WHITE } },
				{ feedbackId: 'signal', options: { input: name, state: 'stalled' }, style: { bgcolor: AMBER, color: BLACK } },
			],
		}
		presets[`take_reset_${name}`] = {
			type: 'simple',
			name: `${name}: reset take`,
			style: { text: `${name}\nRESET TAKE\n${v(varId(name, 'next_take'))}`, size: '14', color: WHITE, bgcolor: BLACK },
			steps: [{ down: [{ actionId: 'reset_take', options: { input: name } }], up: [] }],
			feedbacks: [],
		}
	}

	presets.start_all = {
		type: 'simple',
		name: 'Start all',
		style: { text: '● REC ALL', size: '18', color: WHITE, bgcolor: BLACK },
		steps: [{ down: [{ actionId: 'record_start', options: { input: ALL, clip: '' } }], up: [] }],
		feedbacks: [{ feedbackId: 'recording', options: { input: ALL }, style: { bgcolor: RED, color: WHITE } }],
	}
	presets.stop_all = {
		type: 'simple',
		name: 'Stop all',
		style: { text: '■ STOP ALL', size: '18', color: WHITE, bgcolor: BLACK },
		steps: [{ down: [{ actionId: 'record_stop', options: { input: ALL } }], up: [] }],
		feedbacks: [],
	}
	presets.shoot = {
		type: 'simple',
		name: 'Shoot name + connection',
		style: { text: `SHOOT\n${v('shoot')}`, size: '14', color: WHITE, bgcolor: BLACK },
		steps: [],
		feedbacks: [{ feedbackId: 'connected', options: {}, isInverted: true, style: { bgcolor: RED, color: WHITE } }],
	}
	presets.shoot_today = {
		type: 'simple',
		name: "Set shoot to today's date",
		style: { text: 'SHOOT =\nTODAY', size: '14', color: WHITE, bgcolor: BLACK },
		steps: [
			{
				down: [
					{ actionId: 'set_shoot', options: { shoot: '$(internal:date_y)-$(internal:date_m)-$(internal:date_d)' } },
				],
				up: [],
			},
		],
		feedbacks: [],
	}

	const pipelines = self.pipelineNames()
	for (const p of pipelines) {
		const pv = (suffix: string) => v(pipelineVarId(p, suffix))
		presets[`pipe_toggle_${p}`] = {
			type: 'simple',
			name: `${p}: start / stop`,
			style: { text: `${p}\n${pv('state')}`, size: '14', color: WHITE, bgcolor: BLACK },
			steps: [{ down: [{ actionId: 'pipeline_toggle', options: { pipeline: p, force: false } }], up: [] }],
			feedbacks: [{ feedbackId: 'pipeline_onair', options: { pipeline: p }, style: { bgcolor: GREEN, color: WHITE } }],
		}
		for (const slot of ['primary', 'secondary'] as const) {
			const n = slot === 'primary' ? 1 : 2
			presets[`pipe_out${n}_${p}`] = {
				type: 'simple',
				name: `${p}: output ${n} toggle`,
				style: { text: `${p}\nOUT ${n}\n${pv(`out${n}_state`)}`, size: '14', color: WHITE, bgcolor: BLACK },
				steps: [{ down: [{ actionId: 'output_toggle', options: { pipeline: p, slot } }], up: [] }],
				feedbacks: [{ feedbackId: 'pipeline_slot', options: { pipeline: p, slot } }],
			}
		}
		presets[`pipe_rec_${p}`] = {
			type: 'simple',
			name: `${p}: program record toggle`,
			style: { text: `${p}\nPGM REC\n${pv('rec_take')}`, size: '14', color: WHITE, bgcolor: BLACK },
			steps: [{ down: [{ actionId: 'pipeline_record_toggle', options: { pipeline: p } }], up: [] }],
			feedbacks: [
				{ feedbackId: 'pipeline_recording', options: { pipeline: p }, style: { bgcolor: RED, color: WHITE } },
			],
		}
		const cut = (label: string, to: string) => {
			presets[`pipe_cut_${to}_${p}`] = {
				type: 'simple',
				name: `${p}: cut to ${to}`,
				style: { text: `${p}\n${label}`, size: '14', color: WHITE, bgcolor: BLACK },
				steps: [{ down: [{ actionId: 'pipeline_cut', options: { pipeline: p, to } }], up: [] }],
				feedbacks: [],
			}
		}
		cut('CUT\nPRIMARY', 'primary')
		cut('CUT\nBACKUP', 'backup')
		cut('CUT\nSLATE', 'placeholder')
		presets[`pipe_swap_${p}`] = {
			type: 'simple',
			name: `${p}: swap primary / backup`,
			style: { text: `${p}\nSWAP`, size: '14', color: WHITE, bgcolor: BLACK },
			steps: [{ down: [{ actionId: 'pipeline_swap', options: { pipeline: p } }], up: [] }],
			feedbacks: [],
		}
		presets[`pipe_lock_${p}`] = {
			type: 'simple',
			name: `${p}: failover lock toggle`,
			style: { text: `${p}\nLOCK`, size: '14', color: WHITE, bgcolor: BLACK },
			steps: [{ down: [{ actionId: 'pipeline_lock', options: { pipeline: p, mode: 'toggle' } }], up: [] }],
			feedbacks: [{ feedbackId: 'pipeline_locked', options: { pipeline: p }, style: { bgcolor: BLUE, color: WHITE } }],
		}
		presets[`pipe_autoreturn_${p}`] = {
			type: 'simple',
			name: `${p}: auto-return to primary toggle`,
			style: { text: `${p}\nAUTO\nRETURN`, size: '14', color: WHITE, bgcolor: BLACK },
			steps: [{ down: [{ actionId: 'pipeline_auto_return', options: { pipeline: p, mode: 'toggle' } }], up: [] }],
			feedbacks: [
				{ feedbackId: 'pipeline_auto_return', options: { pipeline: p }, style: { bgcolor: GREEN, color: WHITE } },
			],
		}
		presets[`pipe_emergency_${p}`] = {
			type: 'simple',
			name: `${p}: EMERGENCY cut to placeholder`,
			style: { text: `${p}\nEMERGENCY`, size: '14', color: WHITE, bgcolor: RED },
			steps: [{ down: [{ actionId: 'pipeline_emergency', options: { pipeline: p } }], up: [] }],
			feedbacks: [],
		}
		presets[`pipe_take_${p}`] = {
			type: 'simple',
			name: `${p}: TAKE preview to air`,
			style: { text: `${p}\nTAKE\n${pv('preview')}`, size: '14', color: WHITE, bgcolor: BLACK },
			steps: [{ down: [{ actionId: 'pipeline_take', options: { pipeline: p } }], up: [] }],
			feedbacks: [],
		}
		pipelineSourceRefs(self.pipeline(p)).forEach((ref, i) => {
			const label = ref.replace(/^(input|media|pgm):/, '')
			const tally = [
				{
					feedbackId: 'pipeline_source_tally' as const,
					options: { pipeline: p, source: ref, state: 'preview' },
					style: { bgcolor: GREEN, color: WHITE },
				},
				{
					feedbackId: 'pipeline_source_tally' as const,
					options: { pipeline: p, source: ref, state: 'program' },
					style: { bgcolor: RED, color: WHITE },
				},
			]
			presets[`pipe_pvw_${p}_${i}`] = {
				type: 'simple',
				name: `${p}: preview ${ref}`,
				style: { text: `${label}\nPVW`, size: '14', color: WHITE, bgcolor: BLACK },
				steps: [{ down: [{ actionId: 'pipeline_preview', options: { pipeline: p, source: ref } }], up: [] }],
				feedbacks: tally,
			}
			presets[`pipe_hot_${p}_${i}`] = {
				type: 'simple',
				name: `${p}: cut to ${ref}`,
				style: { text: `${label}\nCUT`, size: '14', color: WHITE, bgcolor: BLACK },
				steps: [{ down: [{ actionId: 'pipeline_cut_source', options: { pipeline: p, source: ref } }], up: [] }],
				feedbacks: tally.slice(1),
			}
		})
		presets[`pipe_role_${p}`] = {
			type: 'simple',
			name: `${p}: on-air role + failover`,
			style: { text: `${p}\n${pv('role')}`, size: '14', color: WHITE, bgcolor: BLACK },
			steps: [],
			feedbacks: [{ feedbackId: 'pipeline_role', options: { pipeline: p } }],
		}
	}

	const structure: CompanionPresetSection<ModuleSchema>[] = [
		{
			id: 'recording',
			name: 'Recording',
			definitions: [
				{ id: 'all', name: 'All inputs', type: 'simple', presets: ['start_all', 'stop_all', 'shoot', 'shoot_today'] },
				...names.map((n) => ({
					id: `in_${n}`,
					name: n,
					type: 'simple' as const,
					presets: [`rec_${n}`, `sig_${n}`, `take_reset_${n}`],
				})),
			],
		},
		{
			id: 'pipelines',
			name: 'Pipelines',
			definitions: pipelines.map((p) => ({
				id: `pipe_${p}`,
				name: p,
				type: 'simple' as const,
				presets: [
					`pipe_toggle_${p}`,
					`pipe_out1_${p}`,
					`pipe_out2_${p}`,
					`pipe_rec_${p}`,
					`pipe_role_${p}`,
					`pipe_cut_primary_${p}`,
					`pipe_cut_backup_${p}`,
					`pipe_cut_placeholder_${p}`,
					`pipe_swap_${p}`,
					`pipe_lock_${p}`,
					`pipe_autoreturn_${p}`,
					`pipe_emergency_${p}`,
				],
			})),
		},
		{
			id: 'master_control',
			name: 'Master control',
			definitions: pipelines.map((p) => {
				const refs = pipelineSourceRefs(self.pipeline(p))
				return {
					id: `mc_${p}`,
					name: p,
					type: 'simple' as const,
					presets: [
						...refs.map((_, i) => `pipe_pvw_${p}_${i}`),
						`pipe_take_${p}`,
						`pipe_emergency_${p}`,
						`pipe_lock_${p}`,
						`pipe_autoreturn_${p}`,
						`pipe_swap_${p}`,
						...refs.map((_, i) => `pipe_hot_${p}_${i}`),
					],
				}
			}),
		},
	]
	self.setPresetDefinitions(structure, presets)
}
