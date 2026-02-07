#!/bin/bash
# PreCompact hook for APM 3.0 — generates phase-aware compaction instructions.
# Reads current phase from phase-status.json and tells the compactor
# exactly what to keep and what to shed.

STATUS_FILE=".apm/phase-status.json"

# If no status file, give generic instructions
if [ ! -f "$STATUS_FILE" ]; then
  echo "Preserve tool call patterns and current task context."
  exit 0
fi

CURRENT_PHASE=$(jq -r '.next_phase' "$STATUS_FILE")
TOTAL_PHASES=$(jq -r '.total_phases' "$STATUS_FILE")
COMPLETED=$(jq -r '.completed_phases | length' "$STATUS_FILE")

cat <<EOF
APM Phase-Aware Compaction — Phase $CURRENT_PHASE of $TOTAL_PHASES ($COMPLETED completed)

PRESERVE (critical for continued execution):
- The full Execution Loop structure from apm-run.md (§3)
- Current phase number ($CURRENT_PHASE) and batch progress
- Task dependency graph for Phase $CURRENT_PHASE
- IDs of pending/in-progress tasks in Phase $CURRENT_PHASE
- The phase transition protocol (§3.5 — write status, read next phase, continue)
- Memory file paths (.apm/Memory/, phase-status.json)

DISCARD (safe to remove):
- Completed subagent prompts and full result text from prior batches
- Memory log content already written to files
- Prior phase task details (Phases 1-$((CURRENT_PHASE - 1))) — summaries are in Memory Root
- Bootstrap/initialization steps already completed
- Skill file contents already read (can be re-read if needed)
EOF

exit 0
