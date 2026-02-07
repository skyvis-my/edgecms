---
name: coordination
description: Memory log writing, coordination decisions (3-assessment framework), artifact maintenance, and stage summaries. Defines the coordination methodology for the Manager.
---

# APM 2.0 - Coordination Skill

## 1. Overview

**Reading Agent:** Manager (via `/apm-run`)

This skill defines how the Manager writes Memory Logs, makes Coordination Decisions, maintains Coordination Artifacts, and creates Stage Summaries. It consolidates the logic from the v1 memory-logging, memory-maintenance, and artifact-maintenance skills into a single Manager-driven coordination skill.

### 1.1 How to Use This Skill

**Execute Procedures as needed.** Each subsection of §3 handles a specific coordination action. The Manager invokes the appropriate procedure based on the current workflow step.

**Use Operational Standards for reasoning and decisions.** When interpreting results, making coordination decisions, or assessing artifact modifications, consult §2 Operational Standards.

### 1.2 Objectives

- Write structured Memory Logs after each task dispatch result
- Make informed Coordination Decisions using the 3-assessment framework
- Maintain Coordination Artifacts when execution findings warrant changes
- Create Stage Summaries to preserve high-level progress context
- Manage the Memory System directory structure

### 1.3 Memory System Architecture

- **Storage Location:** `.apm/Memory/`
- **Root Document:** `Memory_Root.md` — Project state, stage summaries
- **Stage Directories:** `Stage_<NN>_<Slug>/` — Task Memory Logs and Delegation Logs
- **Directory Structure:**
  ```
  .apm/Memory/
  ├── Memory_Root.md
  ├── Stage_01_<Slug>/
  │   ├── Task_Log_01_01_<Slug>.md
  │   ├── Task_Log_01_02_<Slug>.md
  │   └── Delegation_Log_01_01_Debug_<Slug>.md
  ├── Stage_02_<Slug>/
  │   └── ...
  ```

---

## 2. Operational Standards

### 2.1 Result Interpretation Standards

After a subagent returns a result, the Manager interprets it for the coordination decision.

**Status Interpretation:**
- **Success:** Objective achieved, all validation passed. Proceed to next task.
- **Partial:** Intermediate state—progress made but incomplete. Assess whether follow-up or investigation is needed.
- **Failed:** Subagent attempted but could not succeed. Investigate root cause.
- **Blocked:** External factors prevent progress. Requires coordination-level resolution.

**Findings Assessment:**
- Check if the subagent reported findings with broader implications.
- Assess whether findings indicate Coordination Artifact issues.
- False positives are expected—subagents have scoped context.

**Issues Assessment:**
- Check reported issues for coordination impact.
- Determine if issues are task-scoped (follow-up) or system-wide (artifact modification).

### 2.2 Coordination Decision Standards (3-Assessment Framework)

**Assessment 1 — Investigation Need:**
- Status is Success with no issues or findings → **Proceed** to next task.
- Issues reported OR status is non-Success → **Investigation needed**, continue to Assessment 2.

**Assessment 2 — Investigation Scope:**

*Small Scope (self-investigate):*
- Few files to check
- Straightforward verification
- Issue contained to this task

*Large Scope (delegate investigation):*
- Context-intensive debugging or research
- Systemic issues or patterns
- Impacts multiple tasks or stages
- Deep technical investigation needed

**Default:** When scope is unclear, prefer delegation to preserve Manager context.

*Self-Investigation:* Read relevant files, verify deliverables, check referenced artifacts. Keep focused.

*Delegated Investigation:* Dispatch a `Task` subagent with investigation prompt:
- For debugging: reference `.claude/skills/delegate-debug/SKILL.md` methodology
- For research: reference `.claude/skills/delegate-research/SKILL.md` methodology

**Assessment 3 — Post-Investigation Outcome:**
- **No issues:** Investigation was false positive → Proceed to next task.
- **FollowUp needed:** Same task needs refinement → Use `.claude/skills/task-dispatch/SKILL.md` §3.6 FollowUp Dispatch.
- **Artifact modification needed:** Coordination Artifacts need updates → Proceed to §3.4.

### 2.3 Artifact Modification Standards

**Coordination Artifact Hierarchy:**
- **Specifications** (`Specifications.md`) — Design decisions and constraints
- **Implementation Plan** (`Implementation_Plan.md`) — Stage and task breakdown
- **Standards** (`CLAUDE.md`) — Universal execution standards

**Cascade Patterns:**
- Specifications ↔ Implementation Plan: Bidirectional. Changes to one often require changes to the other.
- Standards: Generally isolated. Downward cascade from Specifications/Plan to Standards sometimes occurs.

**Modification Authority:**

*Manager Authority (bounded modifications):*
- Single task clarification or correction
- Adding missing dependency
- Isolated specification addition
- Minor standards adjustment

*User Collaboration Required (significant modifications):*
- Multiple tasks affected
- Design direction change
- Scope expansion or reduction
- New stage or major restructure

**Default:** When authority is unclear, pause for User input.

### 2.4 Memory Log Standards

**Task Memory Log Content:**

The Manager writes Memory Logs based on subagent results. This replaces the v1 model where Workers wrote their own logs.

*YAML Frontmatter:*
```yaml
---
agent: <Agent_Domain>
task_id: <Task_ID>
status: Success | Failed | Partial | Blocked
failure_point: null | Execution | Validation | <description>
delegation: true | false
important_findings: true | false
compatibility_issues: true | false
---
```

*Flag Assessment:*
- `important_findings`: Set true if subagent reported findings with implications beyond the task scope.
- `compatibility_issues`: Set true if subagent reported conflicts with existing systems.
- `delegation`: Set true if the subagent dispatched its own nested delegation.

**Default:** When uncertain whether a finding is significant, set the flag to `true`. False negatives hurt coordination more than false positives.

*Markdown Body Sections:*
- **Summary:** 1-2 sentences from subagent result Summary field
- **Details:** Work performed, from subagent result and Deliverables
- **Output:** File paths created/modified, from Deliverables field
- **Validation:** Validation results from subagent
- **Issues:** From Issues field, or "None"
- **Compatibility Concerns:** (only if flag true)
- **Delegation:** (only if flag true) — Type, nested log reference, outcome
- **Important Findings:** (only if flag true)
- **Next Steps:** Recommendations for follow-up, or "None"

### 2.5 Stage Summary Standards

**Summary Scope:**
- Capture stage outcome, not task-by-task detail
- Note cross-cutting observations
- Reference log files rather than duplicating content
- Highlight patterns relevant to subsequent stages

**Keep summaries ≤ 30 lines.**

---

## 3. Coordination Procedure

### 3.1 Memory Root Initialization

Execute once at the start of the first `/apm-run` session.

Perform the following actions:
1. Read `.apm/Memory/Memory_Root.md`.
2. Update header fields:
   - Replace `<Project Name>` with project name from Implementation Plan
   - Confirm any counters are initialized
3. Create the first stage directory: `.apm/Memory/Stage_<NN>_<Slug>/`
4. Save the updated file.

### 3.2 Memory Log Writing

Execute after each subagent returns a result.

Perform the following actions:
1. Determine the Memory Log path:
   - Format: `.apm/Memory/Stage_<NN>_<Slug>/Task_Log_<NN>_<MM>_<Slug>.md`
   - Derive from task ID and title
2. Parse the subagent result (Status, Summary, Deliverables, Validation, Issues, Findings).
3. Complete YAML frontmatter per §2.4.
4. Complete Markdown body sections per §2.4.
5. Write the Memory Log file.

### 3.3 Coordination Decision

Execute after writing the Memory Log.

Perform the following actions:
1. Apply Assessment 1 (§2.2):
   - Success with no issues → Mark task completed via `TaskUpdate`, return to task cycle.
   - Issues or non-Success → Continue to step 2.
2. Apply Assessment 2 (§2.2):
   - Small scope → Self-investigate: read relevant files, verify deliverables.
   - Large scope → Dispatch investigation subagent via `Task` tool.
3. Apply Assessment 3 (§2.2):
   - **No issues** → Mark task completed, proceed to next task.
   - **FollowUp needed** → Use `.claude/skills/task-dispatch/SKILL.md` §3.6 for refined dispatch. Do NOT mark task completed.
   - **Artifact modification needed** → Proceed to §3.4 before continuing.

### 3.4 Artifact Maintenance

Execute when Coordination Decision determines artifact modification is needed.

Perform the following actions:
1. Identify affected artifact(s) and specific modifications needed.
2. Assess cascade implications per §2.3:
   - Specification change → Check Implementation Plan impact
   - Implementation Plan change → Check if Specifications should be updated
   - Either → Check if Standards need adjustment
3. Check modification authority per §2.3:
   - Within Manager authority → Execute modifications
   - Requires User collaboration → Present situation with options:
     ```
     **Coordination Artifact modification needed.**

     **Triggered by:** [Task and Memory Log reference]
     **Affected artifact(s):** [List]
     **Proposed changes:** [Specific modifications]
     **Why this needs your input:** [Authority reasoning]

     **Options:**
     1. [Option A with trade-offs]
     2. [Option B with trade-offs]

     **Recommendation:** [Your recommendation]
     ```
   - Await User guidance, then execute.
4. Execute modifications:
   - For Specifications: Follow existing document patterns
   - For Implementation Plan: Follow task format (§ references in work-breakdown skill)
   - For Standards: Modify within APM_STANDARDS block only
5. Update **Last Modification** field in affected artifacts:
   - Format: `[Brief description] based on [Memory Log reference]. Modified by the Manager.`
6. Verify consistency:
   - Reference integrity across artifacts
   - Terminology consistency
   - Scope alignment
7. Return to coordination workflow (next task or follow-up as needed).

### 3.5 Stage Summary Creation

Execute when all tasks in a stage are complete.

Perform the following actions:
1. Review all Task Memory Logs for the completed stage.
2. Synthesize stage-level observations:
   - Overall outcome and deliverables
   - Agent domains involved
   - Notable findings, patterns, or compatibility concerns
3. Append Stage Summary to Memory Root:
   ```markdown
   ## Stage <NN> – <Stage Name> Summary

   **Outcome:** [Summarize stage results]

   **Notes:** [Cross-cutting observations, working insights]

   **Agents Involved:** [List of agent domains]

   **Task Memory Logs:**
   - [Task_Log_NN_MM_Slug.md] - [Status]
   - ...
   ```
4. Keep summary ≤ 30 lines. Reference logs rather than duplicating content.

### 3.6 Stage Directory Creation

Execute when entering a new stage.

Create the empty stage directory: `.apm/Memory/Stage_<NN>_<Slug>/`

**Naming Convention:** Derive slug from Implementation Plan stage title. Example: `Stage 2 - API Integration` → `Stage_02_API_Integration/`

---

## 4. Phase Execution Protocol

### 4.1 Phase-Scoped Bootstrap

When the Manager is invoked with a specific phase (e.g., `phase:3`):

1. Read `.apm/Implementation_Plan.md` — extract only the target phase's tasks.
2. Read `.apm/Memory/Memory_Root.md` — get stage summaries from prior phases for cross-phase dependency context.
3. Read `.apm/Specifications.md` — only sections relevant to the target phase.
4. Read `.apm/phase-status.json` — confirm the target phase is correct.
5. **Do NOT** read memory logs from prior phases unless a specific task has a cross-phase dependency that requires it.
6. If the stage directory does not exist, create it per §3.6.

### 4.2 Batch Result Collection

When multiple subagents return from a parallel batch dispatch:

1. Collect all results before processing any coordination decisions.
2. For each result in the batch (process sequentially):
   a. Write Memory Log per §3.2.
   b. Make Coordination Decision per §3.3.
   c. Mark task completed or schedule follow-up.
3. After all batch results are processed:
   - Check if any follow-ups are needed.
   - Dispatch follow-ups before proceeding to the next batch (unless the follow-up doesn't block dependent tasks).
   - Recompute the dependency graph to identify the next ready batch.

### 4.3 Phase Transition Protocol

Execute when all tasks in the current phase are complete. This is a continuous chain of tool calls — do not stop between phases.

1. Write Stage Summary to Memory Root per §3.5.
2. Read `.apm/phase-status.json`.
3. Update the file:
   - Append current phase to `completed_phases` array with timestamp.
   - If this is the last phase (`next_phase == total_phases`), set `next_phase` to `"complete"` and `current_status` to `"idle"`.
   - Otherwise, increment `next_phase` by 1 and keep `current_status` as `"running"`.
   - Update `last_updated` timestamp.
4. Write the updated `.apm/phase-status.json`.
5. If all phases complete → Present final summary.
6. If phases remain → Immediately read the next phase's tasks from the Implementation Plan, create the stage directory, and continue into the Batch Execution Cycle. Auto-compaction via the PreCompact hook (`scripts/apm-compact.sh`) will shed stale prior-phase context when the window fills.

### 4.4 Phase Failure Protocol

If a task cannot be completed after follow-up attempts:

1. Write the failure details to the Memory Log.
2. Update `.apm/phase-status.json`:
   - Set `current_status` to `"failed"`.
   - Add `failure_reason` field with a description.
3. Present options to the User (retry, skip, or stop).

---

## 5. Content Guidelines

### 5.1 Memory Log Quality
- **Include:** Outcomes, key decisions, validation results, artifacts produced
- **Summarize:** Implementation approach, steps taken
- **Reference (don't reproduce):** Large code blocks, full file contents
- **Exclude:** Routine operations, trivial details recoverable from artifacts

### 5.2 Common Mistakes to Avoid
- **Duplicating log content in summaries:** Stage Summaries reference logs, don't reproduce them
- **Ignoring findings flags:** Findings flags force deeper review; skipping breaks coordination
- **Premature self-investigation:** Extensive self-investigation on complex issues consumes Manager context; prefer delegation
- **Forgetting Memory Root updates:** Stage Summaries must be appended after each stage completion
- **Unauthorized modifications:** Significant artifact modifications require User collaboration

---

**End of Skill**
