import assert from "node:assert/strict"
import { cp, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import {
  configureRoleModels,
  listSavedWorkflows,
  parseOpenUltraCodeOptions,
  parseWorkflowMeta,
  runDynamicWorkflow,
  saveWorkflowScript,
  validateAgentOutputSchema
} from "../src/index.js"

async function createAgentSandbox(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "ultracode-role-models-"))
  await cp(join(process.cwd(), "assets", "agents"), join(root, ".opencode", "agents"), { recursive: true })
  return root
}

describe("configureRoleModels & options.models", () => {
  it("sets per-role models, --all, and resets workflow roles to inherit", async () => {
    const root = await createAgentSandbox()
    try {
      const initial = await configureRoleModels(root, {})
      assert.equal(initial.changed, false)
      assert.equal(initial.models.planner, "inherit")
      assert.equal(initial.models.adversary, "inherit")
      assert.ok(initial.models.panelA.endsWith("#max"))

      const updated = await configureRoleModels(root, {
        planner: "acme/model-alpha#max",
        implementer: "acme/model-beta#high",
        adversary: "acme/model-gamma"
      })
      assert.equal(updated.changed, true)
      assert.equal(updated.models.planner, "acme/model-alpha#max")
      assert.equal(updated.models.implementer, "acme/model-beta#high")
      assert.equal(updated.models.adversary, "acme/model-gamma")
      assert.equal(updated.models.verifier, "inherit")

      const setAll = await configureRoleModels(root, {
        all: "acme/model-delta#high"
      })
      assert.equal(setAll.changed, true)
      assert.equal(setAll.models.coordinator, "acme/model-delta#high")
      assert.equal(setAll.models.planner, "acme/model-delta#high")
      assert.equal(setAll.models.verifier, "acme/model-delta#high")

      const resetAll = await configureRoleModels(root, {
        all: "inherit"
      })
      assert.equal(resetAll.changed, true)
      assert.equal(resetAll.models.planner, "inherit")
      assert.equal(resetAll.models.implementer, "inherit")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("validates models in parseOpenUltraCodeOptions", () => {
    const valid = parseOpenUltraCodeOptions({
      models: {
        orchestratorSelects: true,
        default: "acme/model-alpha#max",
        adversary: "acme/model-beta#high",
        implementer: "inherit"
      }
    })
    assert.equal(valid.ok, true)
    if (valid.ok) {
      assert.deepEqual(valid.value.models, {
        orchestratorSelects: true,
        default: "acme/model-alpha#max",
        adversary: "acme/model-beta#high",
        implementer: "inherit"
      })
    }

    const invalid = parseOpenUltraCodeOptions({
      models: {
        orchestratorSelects: "yes" as unknown as boolean,
        unknownRole: "acme/model-beta",
        panelA: "inherit"
      }
    })
    assert.equal(invalid.ok, false)
  })
})

describe("Dynamic Workflows (runDynamicWorkflow, replay journal, saved workflows)", () => {
  it("parses meta, runs phase/pipeline/parallel/agent, and replays cached prefix calls on resume", async () => {
    const root = await mkdtemp(join(tmpdir(), "ultracode-dyn-wf-"))
    try {
      const script = `export const meta = {
  name: "audit-routes",
  description: "Audit route handlers in parallel",
  phases: ["Discover", "Audit"]
}

phase("Discover")
log("Starting discovery")
const found = await agent("List route files", { role: "researcher" })

phase("Audit")
const results = await pipeline(found.files, (file) =>
  agent("Audit " + file, { label: file, role: "adversary" })
)
return results.filter(Boolean)
`
      const parsed = parseWorkflowMeta(script)
      assert.equal(parsed.meta?.name, "audit-routes")
      assert.deepEqual(parsed.meta?.phases, ["Discover", "Audit"])

      const executedPrompts: Array<{ prompt: string; model?: string }> = []
      const firstRun = await runDynamicWorkflow({
        projectRoot: root,
        runId: "wf_test_1",
        script,
        roleModels: {
          researcher: "acme/model-fast",
          adversary: "acme/model-alpha#max"
        },
        executor: async (prompt, opts) => {
          executedPrompts.push({ prompt, ...(opts.model === undefined ? {} : { model: opts.model }) })
          if (prompt === "List route files") {
            return { files: ["src/a.ts", "src/b.ts"] }
          }
          return { file: opts.label, ok: true }
        }
      })

      assert.equal(firstRun.status, "completed")
      assert.equal(firstRun.executedCallCount, 3)
      assert.equal(firstRun.cachedCallCount, 0)
      assert.equal(executedPrompts[0]?.model, "acme/model-fast")
      assert.equal(executedPrompts[1]?.model, "acme/model-alpha#max")

      // Resume from wf_test_1: all 3 calls match in order and return from cache with 0 executor invocations.
      let resumeExecutions = 0
      const resumedRun = await runDynamicWorkflow({
        projectRoot: root,
        runId: "wf_test_2",
        resumeRunId: "wf_test_1",
        script,
        executor: async () => {
          resumeExecutions += 1
          return {}
        }
      })

      assert.equal(resumedRun.status, "completed")
      assert.equal(resumedRun.cachedCallCount, 3)
      assert.equal(resumedRun.executedCallCount, 0)
      assert.equal(resumeExecutions, 0)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("blocks Date.now(), Math.random(), and contradictory schemas inside dynamic workflows", async () => {
    const root = await mkdtemp(join(tmpdir(), "ultracode-dyn-guard-"))
    try {
      const dateRun = await runDynamicWorkflow({
        projectRoot: root,
        script: "return Date.now()"
      })
      assert.equal(dateRun.status, "failed")
      assert.match(dateRun.error ?? "", /Date\.now\(\) is disabled/u)

      const randomRun = await runDynamicWorkflow({
        projectRoot: root,
        script: "return Math.random()"
      })
      assert.equal(randomRun.status, "failed")
      assert.match(randomRun.error ?? "", /Math\.random\(\) is disabled/u)

      const contradiction = validateAgentOutputSchema({
        type: "object",
        additionalProperties: false,
        required: ["files", "missingKey"],
        properties: { files: { type: "array" } }
      })
      assert.match(contradiction ?? "", /schema contradiction/u)

      await assert.rejects(
        () =>
          runDynamicWorkflow({
            projectRoot: root,
            runId: "../traversal",
            script: "return 1"
          }),
        /runId must match/u
      )
      await assert.rejects(
        () =>
          runDynamicWorkflow({
            projectRoot: root,
            resumeRunId: "../../traversal",
            script: "return 1"
          }),
        /resumeRunId must match/u
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("saves and lists .claude/workflows/<name>.js scripts and refuses symlinks", async () => {
    const root = await mkdtemp(join(tmpdir(), "ultracode-saved-wf-"))
    try {
      const script = `export const meta = { name: "triage", description: "Triage issues" }\nreturn await agent("Triage " + JSON.stringify(args))\n`
      const savedPath = await saveWorkflowScript(root, "triage", script, "project")
      assert.ok(savedPath.endsWith(".claude/workflows/triage.js"))

      const listed = await listSavedWorkflows(root)
      assert.equal(listed.length, 1)
      assert.equal(listed[0]?.name, "triage")

      const runByName = await runDynamicWorkflow({
        projectRoot: root,
        workflowName: "triage",
        args: [101, 102],
        executor: async (prompt) => ({ prompt })
      })
      assert.equal(runByName.status, "completed")
      assert.deepEqual(runByName.output, { prompt: "Triage [101,102]" })

      const targetFile = join(root, "outside.js")
      await writeFile(targetFile, "// outside", "utf8")
      await symlink(targetFile, join(root, ".claude", "workflows", "linked.js"))
      await assert.rejects(
        () => saveWorkflowScript(root, "linked", script, "project"),
        /symlink/i
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
