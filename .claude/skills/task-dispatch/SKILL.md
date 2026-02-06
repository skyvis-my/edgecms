---
name: task-dispatch
description: Worker prompt construction, model selection decision tree, structured result format, and dispatch procedure via native Task subagents. Defines the Task Dispatch methodology for the Manager.
---

# APM 2.0 - Task Dispatch Skill

## 1. Overview

**Reading Agent:** Manager (via `/apm-run`)

This skill defines how the Manager constructs worker prompts and dispatches tasks to subagents via the `Task` tool. It replaces the copy-paste Task Assignment workflow with automatic subagent dispatch.

### 1.1 How to Use This Skill

**Execute the Procedure.** When the Manager needs to dispatch a task, follow §3 Task Dispatch Procedure. The procedure covers context analysis, prompt construction, model selection, and dispatch.

**Use Operational Standards for decisions.** When determining context depth, selecting models, or handling delegation steps, consult §2 Operational Standards.

### 1.2 Objectives

- Construct self-contained worker prompts that enable subagent execution without access to Coordination Artifacts
- Analyze task dependencies and provide appropriate context
- Select the optimal model tier for each task
- Dispatch via the `Task` tool and parse structured results

### 1.3 Outputs

**Worker Prompt:** A self-contained prompt dispatched to a `Task` subagent containing all context needed for execution.

**Structured Result:** The subagent returns a structured result that the Manager parses for coordination decisions.

---

## 2. Operational Standards

### 2.1 Model Selection Decision Tree

Select the model tier based on task characteristics:

**opus** — Use for:
- Planning or architecture tasks
- Cross-cutting work spanning 3+ modules or domains
- Complex multi-step tasks requiring 5+ coordinated steps
- Tasks requiring deep reasoning about trade-offs or design decisions

**sonnet** (DEFAULT) — Use for:
- Standard implementation work
- CRUD operations, API endpoints, component creation
- Configuration and setup tasks
- Debugging and bug fixes
- Most feature development work

**haiku** — Use for:
- Simple validation checks (single file, single assertion)
- Configuration verification
- Single-step tasks with clear pass/fail outcomes
- File existence or structure checks

**Decision Rule:** When uncertain, default to **sonnet**. Only use opus when the task genuinely requires deep reasoning across multiple domains. Only use haiku when the task is trivially simple.

### 2.2 Context Dependency Standards

Tasks may depend on outputs from previously completed tasks. Dependency context affects prompt depth.

**Same-Domain Dependencies** (task completed by same agent domain):
- Light contextual reference—key artifacts, file paths, recall anchors
- Assume the subagent can read those files directly

**Cross-Domain Dependencies** (task depends on work from a different agent domain):
- Comprehensive integration context—file reading instructions, output summaries, integration guidance
- Include explicit file paths and what to look for
- Document interfaces and contracts

**Dependency Chain Tracing:**
- Start with direct dependencies from the task description
- For each dependency, check if its own dependencies are relevant
- Stop tracing when an upstream task's context is fully captured by a closer dependency
- When uncertain, include rather than risk missing critical context

### 2.3 Specification Extraction Standards

Workers cannot access `Specifications.md`. The Manager extracts and inlines relevant specification content.

**Include specification content that:**
- Defines interfaces, schemas, or contracts the task must implement
- Establishes constraints on approach, technology, or patterns
- Clarifies design decisions affecting deliverables

**Exclude specification content that:**
- Relates to other domains or stages
- Provides background without actionable constraints
- Is already captured in the task's guidance

**Rule:** Never reference `Specifications.md` by path. Inline the relevant content directly.

### 2.4 Delegation Step Standards

Some tasks include delegation steps (e.g., "Delegate Agent: debug authentication issue"). In the subagent model, these become nested subagent dispatches.

**In the worker prompt:**
- Convert delegation steps to instructions for the subagent to use the `Task` tool itself
- Reference the appropriate delegation skill (`.claude/skills/delegate-debug/SKILL.md` or `.claude/skills/delegate-research/SKILL.md`)
- The worker subagent dispatches its own nested subagent for the delegation

---

## 3. Task Dispatch Procedure

### 3.1 Context Analysis

Perform the following actions:
1. Read the task description from `TaskGet` (contains full Implementation Plan task definition).
2. Parse: Objective, Output, Validation, Guidance, Dependencies, Steps.
3. Identify dependency type for each dependency:
   - Read the completed dependency's Memory Log from `.apm/Memory/`
   - Classify as same-domain or cross-domain
   - Extract key outputs, file paths, interfaces
4. Extract relevant specification content from `Specifications.md` per §2.3.
5. Note any delegation steps per §2.4.

### 3.2 Model Selection

Apply §2.1 Model Selection Decision Tree:
1. Assess task complexity (step count, domain breadth, reasoning depth).
2. Select: `opus`, `sonnet`, or `haiku`.
3. Note selection for `Task` tool `model` parameter.

### 3.3 Worker Prompt Construction

Construct the worker prompt with these sections:

```
# Task: <Title>

## Role
You are a Worker Agent executing a task for the <Project Name> project.
Read `CLAUDE.md` at workspace root for project standards that apply to all work.

## Context from Dependencies
[If dependencies exist:]
This task depends on previously completed work:

**From Task N.M (<Title>):**
- Key outputs: [File paths and artifacts]
- [Integration guidance based on dependency type]

[If no dependencies: omit this section]

## Objective
[Single-sentence task goal from Implementation Plan]

## Detailed Instructions
[Transform Implementation Plan steps into actionable instructions]
[Inline relevant Specification content where it informs decisions]
[Include Guidance field content]

## Expected Output
**Deliverables:** [From Implementation Plan Output field]

## Validation Criteria
[From Implementation Plan Validation field]
[Indicate type: Programmatic, Artifact, or User]
[Provide actionable validation instructions]

## Delegation
[If delegation steps exist:]
This task includes delegation step(s). When you reach a delegation step:
- Read the delegation skill at [path]
- Use the `Task` tool with `subagent_type: general-purpose` and `model: sonnet` to dispatch the delegation
- Integrate findings before continuing

## Result Format
When complete, respond with this exact structure:

**Status:** Success | Partial | Failed | Blocked
**Summary:** [1-2 sentences describing outcome]
**Deliverables:** [List of files created/modified with paths]
**Validation:** [What was validated and results]
**Issues:** [Any problems encountered, or "None"]
**Findings:** [Any discoveries with broader implications, or "None"]
```

### 3.4 Dispatch

Perform the following actions:
1. Dispatch the worker prompt via the `Task` tool:
   - `subagent_type`: `general-purpose`
   - `model`: Selected model from §3.2
   - `description`: Short description (3-5 words) of the task
   - `prompt`: The constructed worker prompt from §3.3
2. Mark the native task as `in_progress` via `TaskUpdate`.
3. Wait for the subagent to return.

### 3.5 Result Parsing

When the subagent returns:
1. Parse the structured result fields: Status, Summary, Deliverables, Validation, Issues, Findings.
2. If the result is not in the expected format, extract the equivalent information from the free-form response.
3. Pass parsed result to the Manager's coordination decision flow (per `.claude/skills/coordination/SKILL.md`).

### 3.6 FollowUp Dispatch

When the coordination decision determines a follow-up is needed:
1. Construct a refined worker prompt with a FollowUp Context section:
   ```
   ## FollowUp Context
   **Previous Issue:** [What went wrong]
   **Investigation Findings:** [What was discovered]
   **Required Refinement:** [Specific correction needed]
   ```
2. Refine Objective, Instructions, Output, and Validation based on what went wrong.
3. Dispatch via the same procedure (§3.4).
4. The follow-up Memory Log overwrites the previous one (same path).

---

## 4. Parallel Batch Dispatch

### 4.1 Dependency Graph Analysis

Before dispatching, the Manager builds a dependency graph for the current phase:

1. Parse all tasks in the target phase from the Implementation Plan.
2. Identify dependencies (both intra-phase and cross-phase).
3. Cross-phase dependencies are satisfied by definition (prior phase completed).
4. Group intra-phase tasks into parallel batches:
   - **Batch 1:** Tasks with no intra-phase dependencies (all ready immediately).
   - **Batch 2:** Tasks whose dependencies are all in Batch 1.
   - **Batch N:** Tasks whose dependencies are all in prior batches.
5. Present the batch plan before dispatching:
   ```
   Phase N batch plan:
   Batch 1: Task N.A, Task N.B (no deps)
   Batch 2: Task N.C (deps: N.A), Task N.D (deps: N.A)
   Batch 3: Task N.E (deps: N.C, N.D)
   ```

### 4.2 Batch Dispatch Procedure

For each batch:

1. **Prepare all prompts first.** Run §3.1–§3.3 for every task in the batch before dispatching any. This ensures consistent context analysis across the batch.
2. **Dispatch all tasks simultaneously.** Issue multiple `Task` tool calls in a single message:
   ```
   Task(subagent_type="general-purpose", model=sonnet, description="Task N.A title", prompt=<prompt_A>)
   Task(subagent_type="general-purpose", model=sonnet, description="Task N.B title", prompt=<prompt_B>)
   ```
   Claude Code executes these in parallel, returning results as they complete.
3. **Mark all batch tasks as `in_progress`** via `TaskUpdate` before or alongside dispatch.
4. **Collect all results.** Wait for all subagents in the batch to return before proceeding.
5. **Process results sequentially.** For each result:
   - Write Memory Log (per coordination skill §3.2)
   - Make Coordination Decision (per coordination skill §3.3)
   - Mark task completed or schedule follow-up
6. **Proceed to next batch** once all tasks in the current batch are resolved (completed or followed-up).

### 4.3 Batch Size Limits

- **Maximum parallel tasks per batch:** 5. If a batch has more than 5 independent tasks, split into sub-batches of 5.
- **Rationale:** Claude Code can handle multiple simultaneous `Task` calls, but too many saturate the context with pending results.

### 4.4 Cross-Batch Follow-Ups

If a task in Batch N fails and needs a follow-up:
- The follow-up dispatch does NOT block the next batch (unless other tasks depend on the failed task).
- Track follow-ups separately and resolve them before any task that depends on them.

---

## 5. Content Guidelines

### 4.1 Prompt Quality
- **Self-contained:** Subagent should never need to ask "where do I find X?"
- **Specific:** Avoid vague instructions; specify files, patterns, constraints
- **Actionable:** Every instruction should be directly executable
- **Scoped:** Include only what's relevant to this task

### 4.2 Common Mistakes to Avoid
- **Referencing inaccessible artifacts:** Never tell the subagent to "see Specifications.md" or "check Implementation Plan"
- **Under-scoped cross-domain context:** Cross-domain dependencies require comprehensive context
- **Vague instructions:** "Implement properly" vs specifying the exact pattern
- **Wrong model selection:** Using opus for simple CRUD wastes resources; using haiku for complex architecture risks quality

---

**End of Skill**
