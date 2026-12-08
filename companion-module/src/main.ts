import { InstanceBase, InstanceStatus, type SomeCompanionConfigField } from '@companion-module/base'
import { GetConfigFields, type ModuleConfig, type ModuleSecrets } from './config.js'
import { UpdateVariableDefinitions } from './variables.js'
import { UpdateActions, type ActionsSchema } from './actions.js'
import { UpdateFeedbacks, type FeedbacksSchema } from './feedbacks.js'
import { UpdatePresets } from './presets.js'
import {
	C2CClient,
	C2CError,
	isNotFound,
	isNotImplemented,
	loadSchedules,
	type AllResult,
	type ConsoleStatus,
	type PipelineSchedule,
	type PipelineView,
} from './api.js'
import {
	variableValues,
	disconnectedValues,
	pipelineValuesAll,
	pipelineDisconnectedValues,
	scheduleCueChoices,
	type VariableValues,
	pipelineSourceRefs,
} from './state.js'
import { UpgradeScripts } from './upgrades.js'

export { UpgradeScripts }

// Schedules change rarely; they are read at this interval (per pipeline), and again right after any action.
const SCHEDULE_POLL_MS = 5000

export type ModuleSchema = {
	config: ModuleConfig
	secrets: ModuleSecrets
	actions: ActionsSchema
	feedbacks: FeedbacksSchema
	variables: VariableValues
}

export default class ModuleInstance extends InstanceBase<ModuleSchema> {
	#secrets: ModuleSecrets = { apiKey: '' }
	#client: C2CClient | null = null
	#timer: NodeJS.Timeout | null = null
	#polling = false
	#status: ConsoleStatus | null = null
	#connected = false
	#inputNames: string[] = []
	#pipelines: PipelineView[] = []
	#pipelineNames: string[] = []
	#schedules: Record<string, PipelineSchedule | null> = {}
	#scheduleNextPollAt = 0
	#sourceKey = ''

	constructor(internal: unknown) {
		super(internal)
	}

	async init(config: ModuleConfig, _isFirstInit: boolean, secrets: ModuleSecrets): Promise<void> {
		await this.configUpdated(config, secrets)
	}

	async destroy(): Promise<void> {
		this.#stopPolling()
	}

	async configUpdated(config: ModuleConfig, secrets: ModuleSecrets): Promise<void> {
		this.#secrets = secrets ?? { apiKey: '' }
		this.#stopPolling()
		this.#status = null
		this.#pipelines = []
		this.#schedules = {}
		this.#scheduleNextPollAt = 0
		this.#connected = false
		this.#rebuildDefinitions()

		if (!config.host || !this.#secrets.apiKey) {
			this.#client = null
			this.updateStatus(InstanceStatus.BadConfig, 'Set the console host and API key')
			return
		}
		this.#client = new C2CClient({ host: config.host, port: config.port || 3020, apiKey: this.#secrets.apiKey })
		this.updateStatus(InstanceStatus.Connecting)
		await this.poll()
		this.#timer = setInterval(() => void this.poll(), Math.max(250, config.pollMs || 1000))
	}

	getConfigFields(): SomeCompanionConfigField[] {
		return GetConfigFields()
	}

	// ---- accessors used by actions / feedbacks / presets ----
	inputNames = (): string[] => this.#inputNames
	status = (): ConsoleStatus | null => this.#status
	isConnected = (): boolean => this.#connected
	pipelineNames = (): string[] => this.#pipelineNames
	pipeline = (name: string): PipelineView | undefined => this.#pipelines.find((p) => p.name === name)
	schedules = (): Record<string, PipelineSchedule | null> => this.#schedules
	schedule = (name: string): PipelineSchedule | null => this.#schedules[name] ?? null

	client(): C2CClient {
		if (!this.#client) throw new C2CError('module not configured', 0)
		return this.#client
	}

	// Runs an action, logs failures, exposes them in $(label:last_error), then refreshes state.
	// A 501 means the console doesn't implement the route yet: warn, don't fail the instance.
	async run(what: string, fn: () => Promise<void>): Promise<void> {
		this.#scheduleNextPollAt = 0 // refresh schedules in the poll that follows this action
		try {
			await fn()
			this.setVariableValues({ last_error: '' })
		} catch (err) {
			const msg = isNotImplemented(err)
				? `${what}: not available on this console version yet`
				: `${what}: ${(err as Error).message}`
			this.log('warn', msg)
			this.setVariableValues({ last_error: msg })
		}
		await this.poll()
	}

	reportAll(results: AllResult[]): void {
		const failed = results.filter((r) => !r.ok)
		if (failed.length) throw new C2CError(failed.map((r) => `${r.input}: ${r.error}`).join('; '), 409)
	}

	async poll(): Promise<void> {
		if (!this.#client || this.#polling) return
		this.#polling = true
		try {
			// An older console without /api/pipelines (404) simply has no pipelines.
			const [status, pipelines] = await Promise.all([
				this.#client.status(),
				this.#client.pipelines().catch((err: unknown) => {
					if (isNotFound(err)) return []
					throw err
				}),
			])
			const names = status.inputs.map((i) => i.name)
			const pipelineNames = pipelines.map((p) => p.name)
			this.#status = status
			this.#pipelines = pipelines
			await this.#refreshSchedules(pipelines)
			const inputsChanged = names.join(',') !== this.#inputNames.join(',')
			const sourceKey = JSON.stringify([
				pipelines.map((p) => [p.name, pipelineSourceRefs(p)]),
				scheduleCueChoices(this.#schedules),
			])
			const pipelinesChanged =
				pipelineNames.join(',') !== this.#pipelineNames.join(',') || sourceKey !== this.#sourceKey
			if (inputsChanged || pipelinesChanged) {
				this.#sourceKey = sourceKey
				this.#inputNames = names
				this.#pipelineNames = pipelineNames
				this.#rebuildDefinitions()
			}
			if (!this.#connected) {
				this.#connected = true
				this.updateStatus(InstanceStatus.Ok)
			}
			this.setVariableValues({ ...variableValues(status), ...pipelineValuesAll(pipelines, this.#schedules) })
		} catch (err) {
			if (this.#connected || this.#status === null) {
				const e = err as C2CError
				this.updateStatus(
					e.status === 401 ? InstanceStatus.AuthenticationFailure : InstanceStatus.ConnectionFailure,
					e.message,
				)
				this.log('warn', `status poll failed: ${e.message}`)
			}
			this.#connected = false
			this.#status = null
			this.#pipelines = []
			this.#schedules = {}
			this.setVariableValues({
				...disconnectedValues(this.#inputNames),
				...pipelineDisconnectedValues(this.#pipelineNames),
			})
		} finally {
			this.#polling = false
			this.checkAllFeedbacks()
		}
	}

	// Schedules are polled every SCHEDULE_POLL_MS rather than on every status poll. Failures map to null per pipeline.
	async #refreshSchedules(pipelines: PipelineView[]): Promise<void> {
		if (Date.now() < this.#scheduleNextPollAt) return
		this.#scheduleNextPollAt = Date.now() + SCHEDULE_POLL_MS
		this.#schedules = await loadSchedules(this.client(), pipelines)
	}

	#rebuildDefinitions(): void {
		UpdateActions(this)
		UpdateFeedbacks(this)
		UpdateVariableDefinitions(this)
		UpdatePresets(this)
	}

	#stopPolling(): void {
		if (this.#timer) clearInterval(this.#timer)
		this.#timer = null
	}
}
