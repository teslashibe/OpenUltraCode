import { access, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export const workflowRoleAgents = {
  coordinator: "open-ultracode.md",
  planner: "open-ultracode-planner.md",
  implementer: "open-ultracode-implementer.md",
  adversary: "open-ultracode-adversary.md",
  reconciler: "open-ultracode-reconciler.md",
  verifier: "open-ultracode-verifier.md",
  researcher: "open-ultracode-researcher.md"
} as const

export const allRoleAgents = {
  ...workflowRoleAgents,
  panelA: "ultracode-fusion-panel-a.md",
  panelB: "ultracode-fusion-panel-b.md",
  decider: "ultracode-fusion-arbiter.md"
} as const

export type WorkflowRole = keyof typeof workflowRoleAgents
export type UltraCodeRole = keyof typeof allRoleAgents

export const roleModelReferencePattern = /^(?:inherit|[A-Za-z0-9][A-Za-z0-9._-]*\/[^\s#]+(?:#[A-Za-z0-9._-]+)?)$/u

export type RoleModelsMap = Readonly<Record<UltraCodeRole, string>>

export interface ConfigureRoleModelsInput {
  readonly all?: unknown
  readonly coordinator?: unknown
  readonly planner?: unknown
  readonly implementer?: unknown
  readonly adversary?: unknown
  readonly reconciler?: unknown
  readonly verifier?: unknown
  readonly researcher?: unknown
  readonly panelA?: unknown
  readonly panelB?: unknown
  readonly decider?: unknown
}

export interface ConfigureRoleModelsResult {
  readonly changed: boolean
  readonly directory: string
  readonly models: RoleModelsMap
  readonly reloadAdvice: string
}

const workflowRolesList = Object.keys(workflowRoleAgents) as readonly WorkflowRole[]
const allRolesList = Object.keys(allRoleAgents) as readonly UltraCodeRole[]

export function isRoleModelReference(value: string, allowInherit = true): boolean {
  if (value === "inherit") return allowInherit
  return /^[A-Za-z0-9][A-Za-z0-9._-]*\/[^\s#]+(?:#[A-Za-z0-9._-]+)?$/u.test(value)
}

export async function configureRoleModels(
  projectRoot: string,
  input: ConfigureRoleModelsInput = {}
): Promise<ConfigureRoleModelsResult> {
  const { targetDir, templateDir } = await resolveAgentDirectories(projectRoot)
  const current = await readCurrentRoleModels(targetDir, templateDir)

  const record = isRecord(input) ? input : {}
  const allValue = record.all !== undefined ? validateRoleSpec(record.all, "all", true) : undefined
  const requested: Record<UltraCodeRole, string> = { ...current }

  if (allValue !== undefined) {
    for (const role of workflowRolesList) {
      requested[role] = allValue
    }
  }

  for (const role of allRolesList) {
    if (record[role] !== undefined) {
      const allowInherit = (workflowRolesList as readonly string[]).includes(role)
      requested[role] = validateRoleSpec(record[role], role, allowInherit)
    }
  }

  const changedRoles = allRolesList.filter((role) => requested[role] !== current[role])
  if (changedRoles.length > 0) {
    await mkdir(targetDir, { recursive: true })
    for (const role of changedRoles) {
      const fileName = allRoleAgents[role]
      const targetPath = join(targetDir, fileName)
      const sourceContent = await readAgentSource(targetDir, templateDir, fileName)
      const updatedContent = applyRoleModelToFrontmatter(sourceContent, fileName, requested[role])
      await atomicWrite(targetPath, updatedContent)
    }
  }

  return {
    changed: changedRoles.length > 0,
    directory: targetDir,
    models: requested,
    reloadAdvice:
      "opencode applies updated agent files on the next dispatch; run opencode reload or restart if a running session cached the previous agent definition."
  }
}

function validateRoleSpec(value: unknown, name: string, allowInherit: boolean): string {
  if (typeof value !== "string" || !isRoleModelReference(value, allowInherit)) {
    throw new TypeError(
      allowInherit
        ? `${name} must be a provider/model[#variant] reference or "inherit"`
        : `${name} must be a provider/model[#variant] reference`
    )
  }
  return value
}

async function resolveAgentDirectories(projectRoot: string): Promise<{
  readonly targetDir: string
  readonly templateDir: string
}> {
  const xdgConfigHome = process.env.XDG_CONFIG_HOME
  const candidates = [
    join(projectRoot, ".opencode", "agents"),
    process.env.OPENCODE_CONFIG_DIR === undefined ? undefined : join(process.env.OPENCODE_CONFIG_DIR, "agents"),
    xdgConfigHome === undefined ? undefined : join(xdgConfigHome, "opencode", "agents"),
    join(homedir(), ".config", "opencode", "agents")
  ].filter((candidate): candidate is string => candidate !== undefined)

  const templateCandidates = [
    join(projectRoot, "assets", "agents"),
    ...candidates
  ]

  let targetDir = join(projectRoot, ".opencode", "agents")
  for (const candidate of candidates) {
    if (await fileExists(join(candidate, "open-ultracode-planner.md")) || await fileExists(join(candidate, "ultracode-fusion-panel-a.md"))) {
      targetDir = candidate
      break
    }
  }

  let templateDir = targetDir
  for (const candidate of templateCandidates) {
    if (await fileExists(join(candidate, "open-ultracode-planner.md"))) {
      templateDir = candidate
      break
    }
  }

  return { targetDir, templateDir }
}

async function readCurrentRoleModels(targetDir: string, templateDir: string): Promise<RoleModelsMap> {
  const entries = await Promise.all(
    allRolesList.map(async (role) => {
      const fileName = allRoleAgents[role]
      const content = await readAgentSource(targetDir, templateDir, fileName).catch(() => "")
      return [role, parseModelFromFrontmatter(content)] as const
    })
  )
  return Object.fromEntries(entries) as unknown as RoleModelsMap
}

async function readAgentSource(targetDir: string, templateDir: string, fileName: string): Promise<string> {
  const targetPath = join(targetDir, fileName)
  if (await fileExists(targetPath)) {
    return readFile(targetPath, "utf8")
  }
  return readFile(join(templateDir, fileName), "utf8")
}

export function parseModelFromFrontmatter(content: string): string {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(content)
  if (match?.[1] === undefined) return "inherit"
  const fm = match[1]
  const modelMatch = /^model:[ \t]*(\S+)[ \t]*$/mu.exec(fm)
  if (modelMatch?.[1] === undefined) return "inherit"
  const variantMatch = /^variant:[ \t]*(\S+)[ \t]*$/mu.exec(fm)
  const model = modelMatch[1]
  const variant = variantMatch?.[1]
  if (variant !== undefined && !model.includes("#")) {
    return `${model}#${variant}`
  }
  return model
}

export function applyRoleModelToFrontmatter(content: string, fileName: string, spec: string): string {
  const match = /^---(\r?\n)([\s\S]*?)\r?\n---(?=\r?\n|$)/u.exec(content)
  if (match?.[1] === undefined || match[2] === undefined) {
    throw new Error(`${fileName} must contain YAML frontmatter`)
  }
  const newline = match[1]
  const body = content.slice(match[0].length)
  const isFusionFile = /^ultracode-fusion-/u.test(fileName)
  const lines = match[2]
    .split(/\r?\n/u)
    .filter((line) => !/^(?:model|variant):[ \t]*/u.test(line) && (!isFusionFile || !/^reasoningEffort:[ \t]*/u.test(line)))

  if (spec !== "inherit") {
    const hashIndex = spec.indexOf("#")
    const baseModel = hashIndex >= 0 ? spec.slice(0, hashIndex) : spec
    const variant = hashIndex >= 0 ? spec.slice(hashIndex + 1) : undefined
    const modeIndex = lines.findIndex((line) => /^mode:[ \t]*/u.test(line))
    const insertAt = modeIndex >= 0 ? modeIndex + 1 : lines.length
    const additions = [`model: ${baseModel}`]
    if (variant !== undefined) {
      additions.push(`variant: ${variant}`)
    }
    if (isFusionFile && variant === "max") {
      additions.push("reasoningEffort: max")
    }
    lines.splice(insertAt, 0, ...additions)
  }

  return `---${newline}${lines.join(newline)}${newline}---${body}`
}

async function atomicWrite(targetPath: string, content: string): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true })
  const tempPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`
  try {
    await writeFile(tempPath, content, "utf8")
    await rename(tempPath, targetPath)
  } catch (error) {
    await unlink(tempPath).catch(() => {})
    throw error
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
