import { lstat, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import vm from "node:vm"

export const MAX_PARALLEL_ITEMS = 4096
export const MAX_AGENT_CALLS_PER_RUN = 1000
export const DEFAULT_MAX_CONCURRENT_AGENTS = 16
export const DEFAULT_MAX_STRUCTURED_OUTPUT_RETRIES = 5
const SAFE_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u

export interface DynamicWorkflowMeta {
  readonly name: string
  readonly description: string
  readonly phases?: readonly string[]
}

export interface DynamicAgentCallOptions {
  readonly label?: string
  readonly role?: string
  readonly model?: string
  readonly schema?: Readonly<Record<string, unknown>>
  readonly stallMs?: number
}

export interface DynamicAgentJournalEntry {
  readonly index: number
  readonly phase: string
  readonly label?: string
  readonly role?: string
  readonly model?: string
  readonly prompt: string
  readonly status: "completed" | "failed"
  readonly result: unknown
  readonly error?: string
}

export interface DynamicWorkflowPhaseSummary {
  readonly title: string
  readonly totalAgents: number
  readonly completedAgents: number
  readonly failedAgents: number
}

export interface DynamicWorkflowRunRecord {
  readonly runId: string
  readonly name: string
  readonly description?: string
  readonly status: "completed" | "failed"
  readonly startedAt: string
  readonly completedAt: string
  readonly phases: readonly DynamicWorkflowPhaseSummary[]
  readonly logs: readonly string[]
  readonly calls: readonly DynamicAgentJournalEntry[]
  readonly cachedCallCount: number
  readonly executedCallCount: number
  readonly output: unknown
  readonly error?: string
}

export type DynamicAgentExecutor = (
  prompt: string,
  options: DynamicAgentCallOptions,
  callIndex: number
) => Promise<unknown>

export interface RunDynamicWorkflowInput {
  readonly projectRoot: string
  readonly script?: string
  readonly workflowName?: string
  readonly args?: unknown
  readonly resumeRunId?: string
  readonly runId?: string
  readonly maxConcurrent?: number
  readonly roleModels?: Readonly<Record<string, string>>
  readonly executor?: DynamicAgentExecutor
}

const META_BLOCK_RE = /^\s*export\s+const\s+meta\s*=\s*(\{[\s\S]*?\})\s*;?/u

/** Parse `export const meta = { name, description, phases? }` from a workflow script. */
export function parseWorkflowMeta(script: string): {
  readonly meta?: DynamicWorkflowMeta
  readonly body: string
} {
  const match = META_BLOCK_RE.exec(script)
  if (match?.[1] === undefined) {
    return { body: script }
  }
  const body = script.slice(match[0].length)
  try {
    const evaluated = vm.runInNewContext(`(${match[1]})`, Object.create(null), { timeout: 250 }) as unknown
    if (!isRecord(evaluated)) return { body }
    const name = typeof evaluated.name === "string" && evaluated.name.trim() ? evaluated.name.trim() : undefined
    const description =
      typeof evaluated.description === "string" && evaluated.description.trim()
        ? evaluated.description.trim()
        : ""
    if (name === undefined) return { body }
    const phases = Array.isArray(evaluated.phases)
      ? Array.from(evaluated.phases as unknown[]).filter((item): item is string => typeof item === "string")
      : undefined
    return {
      meta: {
        name,
        description,
        ...(phases === undefined ? {} : { phases })
      },
      body
    }
  } catch {
    return { body }
  }
}

/** Validate a JSON schema passed to `agent(prompt, { schema })` for obvious contradictions. */
export function validateAgentOutputSchema(schema: Readonly<Record<string, unknown>>): string | undefined {
  const raw = JSON.stringify(schema)
  if (raw.length > 4096) {
    return "schema exceeds 4,096 characters"
  }
  if (
    schema.additionalProperties === false &&
    Array.isArray(schema.required) &&
    isRecord(schema.properties)
  ) {
    const props = schema.properties
    for (const reqKey of schema.required) {
      if (typeof reqKey === "string" && !(reqKey in props)) {
        return `schema contradiction: required key "${reqKey}" is absent from properties while additionalProperties is false`
      }
    }
  }
  return undefined
}

/** Execute a Claude Code-compatible dynamic workflow script with bounded concurrency and replay journaling. */
export async function runDynamicWorkflow(input: RunDynamicWorkflowInput): Promise<DynamicWorkflowRunRecord> {
  const scriptSource = input.script ?? (input.workflowName ? await loadSavedWorkflowScript(input.projectRoot, input.workflowName) : undefined)
  if (scriptSource === undefined || scriptSource.trim().length === 0) {
    throw new TypeError("Provide either script or workflowName")
  }
  if (/\bimport\s*\(/u.test(scriptSource)) {
    throw new TypeError("Dynamic workflow scripts must not contain import() calls")
  }

  const { meta, body } = parseWorkflowMeta(scriptSource)
  const runId = input.runId ?? `wf_${Date.now()}`
  if (!SAFE_RUN_ID_RE.test(runId)) {
    throw new TypeError("runId must match ^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$")
  }
  if (input.resumeRunId !== undefined && !SAFE_RUN_ID_RE.test(input.resumeRunId)) {
    throw new TypeError("resumeRunId must match ^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$")
  }
  const workflowName = meta?.name ?? input.workflowName ?? runId
  const startedAt = new Date().toISOString()

  const priorCalls = input.resumeRunId
    ? await loadRunJournalCalls(input.projectRoot, input.resumeRunId)
    : []
  let cacheValid = priorCalls.length > 0
  let cachedCallCount = 0
  let executedCallCount = 0
  let callCounter = 0

  const envMax = Number(process.env.CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS)
  const maxConcurrent = Math.max(
    1,
    Math.min(256, input.maxConcurrent ?? (Number.isFinite(envMax) && envMax >= 1 ? envMax : DEFAULT_MAX_CONCURRENT_AGENTS))
  )
  const semaphore = createSemaphore(maxConcurrent)

  let currentPhase = meta?.phases?.[0] ?? "Default"
  const phaseOrder: string[] = meta?.phases ? [...meta.phases] : []
  const logs: string[] = []
  const calls: DynamicAgentJournalEntry[] = []

  const ensurePhase = (title: string) => {
    if (!phaseOrder.includes(title)) {
      phaseOrder.push(title)
    }
  }

  const phaseFn = (title: unknown) => {
    if (typeof title === "string" && title.trim().length > 0) {
      currentPhase = title.trim()
      ensurePhase(currentPhase)
    }
  }

  const logFn = (message: unknown) => {
    logs.push(String(message ?? ""))
  }

  const executeAgent = async (
    promptRaw: unknown,
    optsRaw?: unknown,
    inCollection = false
  ): Promise<unknown> => {
    const prompt = typeof promptRaw === "string" ? promptRaw.trim() : ""
    if (!prompt) {
      throw new TypeError("agent() prompt must be a non-empty string")
    }
    const callIndex = callCounter++
    if (callIndex >= MAX_AGENT_CALLS_PER_RUN) {
      throw new Error(`Workflow exceeded maximum of ${MAX_AGENT_CALLS_PER_RUN} agent() calls`)
    }

    const opts = isRecord(optsRaw) ? optsRaw : {}
    const label = typeof opts.label === "string" ? opts.label : undefined
    const role = typeof opts.role === "string" ? opts.role : undefined
    const explicitModel = typeof opts.model === "string" ? opts.model : undefined
    const resolvedModel =
      explicitModel ??
      (role !== undefined && input.roleModels?.[role] && input.roleModels[role] !== "inherit"
        ? input.roleModels[role]
        : input.roleModels?.default)
    const schema = isRecord(opts.schema) ? opts.schema : undefined
    if (schema !== undefined) {
      const contradiction = validateAgentOutputSchema(schema)
      if (contradiction !== undefined) {
        throw new Error(contradiction)
      }
    }

    const phaseTitle = currentPhase
    ensurePhase(phaseTitle)

    // Deterministic replay check: reuse completed result while prompts match in call order.
    if (cacheValid && callIndex < priorCalls.length) {
      const prior = priorCalls[callIndex]
      if (prior !== undefined && prior.prompt === prompt && prior.status === "completed") {
        cachedCallCount += 1
        calls.push(prior)
        return prior.result
      }
      cacheValid = false
    }

    return semaphore.run(async () => {
      executedCallCount += 1
      try {
        const callOptions: DynamicAgentCallOptions = {
          ...(label === undefined ? {} : { label }),
          ...(role === undefined ? {} : { role }),
          ...(resolvedModel === undefined ? {} : { model: resolvedModel }),
          ...(schema === undefined ? {} : { schema })
        }
        const result = input.executor
          ? await input.executor(prompt, callOptions, callIndex)
          : {
              dispatched: true,
              callIndex,
              phase: phaseTitle,
              prompt,
              ...(label === undefined ? {} : { label }),
              ...(role === undefined ? {} : { role }),
              ...(resolvedModel === undefined ? {} : { model: resolvedModel })
            }

        calls.push({
          index: callIndex,
          phase: phaseTitle,
          ...(label === undefined ? {} : { label }),
          ...(role === undefined ? {} : { role }),
          ...(resolvedModel === undefined ? {} : { model: resolvedModel }),
          prompt,
          status: "completed",
          result
        })
        return result
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        calls.push({
          index: callIndex,
          phase: phaseTitle,
          ...(label === undefined ? {} : { label }),
          ...(role === undefined ? {} : { role }),
          ...(resolvedModel === undefined ? {} : { model: resolvedModel }),
          prompt,
          status: "failed",
          result: null,
          error: message
        })
        if (inCollection) {
          return null
        }
        throw error
      }
    })
  }

  const pipelineFn = async <T, R>(items: readonly T[], mapper: (item: T, index: number) => Promise<R> | R): Promise<Array<R | null>> => {
    if (!Array.isArray(items)) {
      throw new TypeError("pipeline() first argument must be an array")
    }
    if (items.length > MAX_PARALLEL_ITEMS) {
      throw new Error(`pipeline() exceeds maximum of ${MAX_PARALLEL_ITEMS} items`)
    }
    return Promise.all(
      items.map(async (item, index) => {
        try {
          return await mapper(item, index)
        } catch {
          return null
        }
      })
    )
  }

  const parallelFn = async <R>(tasks: ReadonlyArray<(() => Promise<R> | R) | Promise<R>>): Promise<Array<R | null>> => {
    if (!Array.isArray(tasks)) {
      throw new TypeError("parallel() argument must be an array")
    }
    if (tasks.length > MAX_PARALLEL_ITEMS) {
      throw new Error(`parallel() exceeds maximum of ${MAX_PARALLEL_ITEMS} items`)
    }
    return Promise.all(
      tasks.map(async (task) => {
        try {
          return typeof task === "function" ? await task() : await task
        } catch {
          return null
        }
      })
    )
  }

  const deterministicError = (fnName: string) => () => {
    throw new Error(`${fnName} is disabled in dynamic workflows so runs remain deterministically resumable; pass timestamps via args instead`)
  }

  const sandbox = {
    args: input.args,
    phase: phaseFn,
    log: logFn,
    agent: (prompt: unknown, opts?: unknown) => executeAgent(prompt, opts, false),
    pipeline: pipelineFn,
    parallel: parallelFn,
    Promise,
    Array,
    Object,
    String,
    Number,
    Boolean,
    JSON,
    Map,
    Set,
    RegExp,
    Error,
    TypeError,
    Math: Object.assign(Object.create(Math), {
      random: deterministicError("Math.random()")
    }),
    Date: new Proxy(Date, {
      apply: deterministicError("Date()"),
      construct(target, argArray, newTarget) {
        if (argArray.length === 0) {
          throw new Error("new Date() without arguments is disabled in dynamic workflows; pass a timestamp via args")
        }
        return Reflect.construct(target, argArray, newTarget) as object
      },
      get(target, prop, receiver) {
        if (prop === "now") {
          return deterministicError("Date.now()")
        }
        return Reflect.get(target, prop, receiver) as unknown
      }
    })
  }

  let output: unknown = null
  let status: "completed" | "failed" = "completed"
  let errorText: string | undefined

  try {
    const wrappedScript = `(async () => {\n${body}\n})()`
    const context = vm.createContext(sandbox)
    output = await (vm.runInContext(wrappedScript, context, { timeout: 30_000 }) as Promise<unknown>)
  } catch (error) {
    status = "failed"
    errorText = error instanceof Error ? error.message : String(error)
  }

  const completedAt = new Date().toISOString()
  const phases: DynamicWorkflowPhaseSummary[] = phaseOrder.map((title) => {
    const phaseCalls = calls.filter((call) => call.phase === title)
    return {
      title,
      totalAgents: phaseCalls.length,
      completedAgents: phaseCalls.filter((call) => call.status === "completed").length,
      failedAgents: phaseCalls.filter((call) => call.status === "failed").length
    }
  })

  const record: DynamicWorkflowRunRecord = {
    runId,
    name: workflowName,
    ...(meta?.description ? { description: meta.description } : {}),
    status,
    startedAt,
    completedAt,
    phases,
    logs,
    calls,
    cachedCallCount,
    executedCallCount,
    output,
    ...(errorText === undefined ? {} : { error: errorText })
  }

  await saveRunJournal(input.projectRoot, record)
  return record
}

/** Save a reusable workflow script to `.claude/workflows/<name>.js` (or `~/.claude/workflows/<name>.js`). */
export async function saveWorkflowScript(
  projectRoot: string,
  name: string,
  script: string,
  scope: "project" | "personal" = "project"
): Promise<string> {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(name)) {
    throw new TypeError("Workflow name must match ^[a-z0-9][a-z0-9_-]{0,63}$")
  }
  const baseDir =
    scope === "project"
      ? join(projectRoot, ".claude", "workflows")
      : join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "workflows")

  if (scope === "project") {
    await rejectSymlink(join(projectRoot, ".claude"))
    await rejectSymlink(baseDir)
  }
  await mkdir(baseDir, { recursive: true })
  const targetPath = join(baseDir, `${name}.js`)
  await rejectSymlink(targetPath)

  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`
  await writeFile(tmpPath, script, "utf8")
  await rename(tmpPath, targetPath)
  return targetPath
}

/** List saved workflows from `.claude/workflows/`, `.opencode/workflows/`, and `~/.claude/workflows/`. */
export async function listSavedWorkflows(projectRoot: string): Promise<Array<DynamicWorkflowMeta & { readonly path: string; readonly scope: "project" | "personal" }>> {
  const dirs: Array<{ readonly dir: string; readonly scope: "project" | "personal" }> = [
    { dir: join(projectRoot, ".claude", "workflows"), scope: "project" },
    { dir: join(projectRoot, ".opencode", "workflows"), scope: "project" },
    { dir: join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "workflows"), scope: "personal" }
  ]

  const seen = new Set<string>()
  const result: Array<DynamicWorkflowMeta & { readonly path: string; readonly scope: "project" | "personal" }> = []

  for (const entry of dirs) {
    const files = await readdir(entry.dir).catch(() => [])
    for (const file of files.sort()) {
      if (!file.endsWith(".js")) continue
      const fullPath = join(entry.dir, file)
      const content = await readFile(fullPath, "utf8").catch(() => undefined)
      if (content === undefined) continue
      const { meta } = parseWorkflowMeta(content)
      const name = meta?.name ?? file.slice(0, -3)
      if (seen.has(name)) continue
      seen.add(name)
      result.push({
        name,
        description: meta?.description ?? "",
        ...(meta?.phases === undefined ? {} : { phases: meta.phases }),
        path: fullPath,
        scope: entry.scope
      })
    }
  }
  return result
}

async function loadSavedWorkflowScript(projectRoot: string, name: string): Promise<string | undefined> {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/iu.test(name)) {
    throw new TypeError("workflowName must match ^[a-z0-9][a-z0-9_-]{0,63}$")
  }
  const listed = await listSavedWorkflows(projectRoot)
  const found = listed.find((item) => item.name === name)
  if (found === undefined) return undefined
  await rejectSymlink(found.path)
  return readFile(found.path, "utf8")
}

function runJournalPath(projectRoot: string, runId: string): string {
  if (!SAFE_RUN_ID_RE.test(runId)) {
    throw new TypeError("Invalid workflow runId")
  }
  return join(projectRoot, ".opencode", "open-ultracode", "workflows", `${runId}.json`)
}

async function saveRunJournal(projectRoot: string, record: DynamicWorkflowRunRecord): Promise<void> {
  const target = runJournalPath(projectRoot, record.runId)
  await rejectSymlink(target)
  await mkdir(dirname(target), { recursive: true })
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
  await writeFile(tmp, JSON.stringify(record, null, 2), "utf8")
  await rename(tmp, target)
}

async function loadRunJournalCalls(projectRoot: string, runId: string): Promise<readonly DynamicAgentJournalEntry[]> {
  try {
    const raw = await readFile(runJournalPath(projectRoot, runId), "utf8")
    const parsed = JSON.parse(raw) as Record<string, unknown>
    return Array.isArray(parsed.calls) ? (parsed.calls as DynamicAgentJournalEntry[]) : []
  } catch {
    return []
  }
}

async function rejectSymlink(targetPath: string): Promise<void> {
  try {
    const st = await lstat(targetPath)
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to write workflow through symlink: ${targetPath}`)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    throw error
  }
}

function createSemaphore(max: number) {
  let active = 0
  const queue: Array<() => void> = []
  return {
    async run<T>(fn: () => Promise<T>): Promise<T> {
      if (active >= max) {
        await new Promise<void>((resolve) => queue.push(resolve))
      }
      active += 1
      try {
        return await fn()
      } finally {
        active -= 1
        const next = queue.shift()
        if (next !== undefined) next()
      }
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
