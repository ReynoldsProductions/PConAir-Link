// HTTP client for the C2C console API (Bearer API key). fetch is injectable for tests.

export interface RecordingInfo {
	id: string
	state: string
	take: number | null
	startTime: string | null
	elapsedMs: number
	recordBytes: number
	outputFilePath: string | null
}

export interface InputStatus {
	name: string
	label: string
	port: number
	enabled: boolean
	signal: 'live' | 'stalled' | 'none' | 'unknown'
	relay: { state: string }
	video: { codec: string; width: number; height: number; fps: number } | null
	bitrateBps: number
	clip: string
	nextTake: number
	nextFile: string
	recording: RecordingInfo | null
}

export interface ConsoleStatus {
	shoot: string
	clearedAt: string | null
	inputs: InputStatus[]
}

export interface AllResult {
	input: string
	ok: boolean
	skipped?: string
	error?: string
	outputFilePath?: string
}

// Pipelines (GET /api/pipelines). Shapes follow docs/PIPELINES_API.md; role and recording are optional
// until the switcher and program-recording routes report them.
export const OUTPUT_SLOTS = ['primary', 'secondary'] as const
export type OutputSlot = (typeof OUTPUT_SLOTS)[number]

export interface OutputSlotStatus {
	state: string
	kbps?: number
	retries?: number
	lastError?: string | null
	nextRetryAt?: string | null
}

// Program recording status, as the console returns it on each pipeline (recordingStatus({kind:'pgm'})).
// `recording` is the OME record object while recording, else null; null for the whole field if OME is down.
export interface ProgramRecordingStatus {
	kind: string
	name: string
	stream: string
	clip: string
	nextTake: number
	nextFile: string
	recording: RecordingInfo | null
}

// Switcher status the console merges into each encode pipeline (null for passthrough).
export interface SwitcherStatus {
	reachable: boolean
	role?: string
	onAir?: string | null
	preview?: string | null
	failoverActive?: boolean
	locked?: boolean
	sources?: Record<string, { healthy: boolean; lastFrameAgeMs?: number }>
}

export const CUT_TARGETS = ['primary', 'backup', 'placeholder'] as const
export type CutTarget = (typeof CUT_TARGETS)[number]

export interface PipelineView {
	name: string
	label: string
	enabled: boolean
	sources?: { primary?: string; backup?: string; placeholder?: string; extra?: string[] }
	outputs?: Partial<Record<OutputSlot, { enabled: boolean }>>
	recording?: ProgramRecordingStatus | null
	switcher?: SwitcherStatus | null
	failover?: { autoReturn?: string }
	status: {
		state: string
		role?: string
		onAir?: string
		slots?: Partial<Record<OutputSlot, OutputSlotStatus>>
		error?: string
	}
}

export class C2CError extends Error {
	readonly status: number
	constructor(message: string, status: number) {
		super(message)
		this.status = status
	}
}

// Routes that a console may not implement yet (program recording returns 501 until its PR lands).
export const isNotImplemented = (err: unknown): boolean => err instanceof C2CError && err.status === 501
export const isNotFound = (err: unknown): boolean => err instanceof C2CError && err.status === 404

type FetchLike = (url: string, init: RequestInit) => Promise<Response>

export class C2CClient {
	readonly #base: string
	readonly #apiKey: string
	readonly #fetch: FetchLike
	readonly #timeoutMs: number

	constructor(opts: { host: string; port: number; apiKey: string; fetchImpl?: FetchLike; timeoutMs?: number }) {
		this.#base = `http://${opts.host}:${opts.port}`
		this.#apiKey = opts.apiKey
		this.#fetch = opts.fetchImpl ?? (async (url, init) => fetch(url, init))
		this.#timeoutMs = opts.timeoutMs ?? 4000
	}

	async #call<T>(method: 'GET' | 'POST', path: string, body?: object): Promise<T> {
		let res: Response
		try {
			res = await this.#fetch(`${this.#base}${path}`, {
				method,
				headers: { Authorization: `Bearer ${this.#apiKey}`, 'Content-Type': 'application/json' },
				body: body === undefined ? undefined : JSON.stringify(body),
				signal: AbortSignal.timeout(this.#timeoutMs),
			})
		} catch (err) {
			throw new C2CError(`console unreachable: ${(err as Error).message}`, 0)
		}
		if (res.status === 401) throw new C2CError('authentication failed — check the API key', 401)
		let payload: { success?: boolean; data?: T; error?: string | null }
		try {
			payload = (await res.json()) as typeof payload
		} catch {
			throw new C2CError(`unexpected response (HTTP ${res.status})`, res.status)
		}
		if (!res.ok || !payload.success) throw new C2CError(payload.error ?? `HTTP ${res.status}`, res.status)
		return payload.data as T
	}

	status = async (): Promise<ConsoleStatus> => this.#call('GET', '/api/status')
	setShoot = async (shoot: string): Promise<{ shoot: string }> => this.#call('POST', '/api/shoot', { shoot })
	setClip = async (input: string, clip: string): Promise<{ clip: string }> =>
		this.#call('POST', `/api/inputs/${encodeURIComponent(input)}/clip`, { clip })
	setNextTake = async (input: string, next: number): Promise<{ nextTake: number }> =>
		this.#call('POST', `/api/inputs/${encodeURIComponent(input)}/take`, { next })
	start = async (input: string, clip?: string): Promise<unknown> =>
		this.#call('POST', `/api/inputs/${encodeURIComponent(input)}/record/start`, clip ? { clip } : {})
	stop = async (input: string): Promise<unknown> =>
		this.#call('POST', `/api/inputs/${encodeURIComponent(input)}/record/stop`, {})
	toggle = async (input: string, clip?: string): Promise<unknown> =>
		this.#call('POST', `/api/inputs/${encodeURIComponent(input)}/record/toggle`, clip ? { clip } : {})
	startAll = async (): Promise<AllResult[]> => this.#call('POST', '/api/record/start-all', {})
	stopAll = async (): Promise<AllResult[]> => this.#call('POST', '/api/record/stop-all', {})

	pipelines = async (): Promise<PipelineView[]> =>
		(await this.#call<{ pipelines: PipelineView[] }>('GET', '/api/pipelines')).pipelines
	pipelineStart = async (name: string): Promise<unknown> =>
		this.#call('POST', `/api/pipelines/${encodeURIComponent(name)}/start`, {})
	// `force` sends {confirm:true}, which the console needs to stop a pipeline other pipelines use as a source.
	pipelineStop = async (name: string, force: boolean): Promise<unknown> =>
		this.#call('POST', `/api/pipelines/${encodeURIComponent(name)}/stop`, force ? { confirm: true } : {})
	outputStart = async (name: string, slot: OutputSlot): Promise<unknown> =>
		this.#call('POST', `/api/pipelines/${encodeURIComponent(name)}/outputs/${slot}/start`, {})
	outputStop = async (name: string, slot: OutputSlot): Promise<unknown> =>
		this.#call('POST', `/api/pipelines/${encodeURIComponent(name)}/outputs/${slot}/stop`, {})
	pipelineRecordStart = async (name: string): Promise<unknown> =>
		this.#call('POST', `/api/pipelines/${encodeURIComponent(name)}/record/start`, {})
	pipelineRecordStop = async (name: string): Promise<unknown> =>
		this.#call('POST', `/api/pipelines/${encodeURIComponent(name)}/record/stop`, {})

	// Operator actions on the switcher (encode pipelines on air).
	pipelineCut = async (name: string, to: string): Promise<unknown> =>
		this.#call('POST', `/api/pipelines/${encodeURIComponent(name)}/cut`, { to })
	pipelineSwap = async (name: string): Promise<unknown> =>
		this.#call('POST', `/api/pipelines/${encodeURIComponent(name)}/swap`, {})
	pipelineLock = async (name: string, locked: boolean): Promise<unknown> =>
		this.#call('POST', `/api/pipelines/${encodeURIComponent(name)}/lock`, { locked })
	// Operator-safe: changes only failover.autoReturn, applied live by the switcher.
	pipelineAutoReturn = async (name: string, enabled: boolean): Promise<unknown> =>
		this.#call('POST', `/api/pipelines/${encodeURIComponent(name)}/auto-return`, { enabled })
	pipelinePreview = async (name: string, source: string): Promise<unknown> =>
		this.#call('POST', `/api/pipelines/${encodeURIComponent(name)}/preview`, { source })
	pipelineTake = async (name: string): Promise<unknown> =>
		this.#call('POST', `/api/pipelines/${encodeURIComponent(name)}/take`, {})
	pipelineEmergency = async (name: string): Promise<unknown> =>
		this.#call('POST', `/api/pipelines/${encodeURIComponent(name)}/emergency`, {})
}
