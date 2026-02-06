#!/bin/bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
STATUS_FILE="$PROJECT_DIR/.apm/phase-status.json"

echo "APM Phase Orchestrator starting..."

while true; do
  # Read current state
  if [ ! -f "$STATUS_FILE" ]; then
    echo "Error: $STATUS_FILE not found. Run /apm-plan first."
    exit 1
  fi

  next_phase=$(jq -r '.next_phase' "$STATUS_FILE")
  total_phases=$(jq -r '.total_phases' "$STATUS_FILE")

  # Exit condition: all phases complete
  if [ "$next_phase" = "complete" ]; then
    echo ""
    echo "========================================="
    echo "  All $total_phases phases complete."
    echo "========================================="
    exit 0
  fi

  echo ""
  echo "-----------------------------------------"
  echo "  Starting Phase $next_phase of $total_phases"
  echo "-----------------------------------------"

  # Reset phase status to running
  jq '.current_status = "running"' "$STATUS_FILE" > "$STATUS_FILE.tmp" \
    && mv "$STATUS_FILE.tmp" "$STATUS_FILE"

  # Launch fresh session for this phase
  claude -p "/apm-run phase:$next_phase" \
    --allowedTools "Bash,Read,Write,Edit,Glob,Grep,Task,TaskCreate,TaskUpdate,TaskList,TaskGet" \
    --max-turns 200

  exit_code=$?

  # Check if phase succeeded
  if [ $exit_code -ne 0 ]; then
    echo ""
    echo "Phase $next_phase session exited with error (code: $exit_code). Pausing."
    echo "To resume, fix the issue and re-run this script."
    exit 1
  fi

  # Verify phase actually completed
  current_status=$(jq -r '.current_status' "$STATUS_FILE")
  if [ "$current_status" != "phase_complete" ]; then
    echo ""
    echo "Phase $next_phase session ended but status is '$current_status', not 'phase_complete'. Pausing."
    exit 1
  fi

  echo "Phase $next_phase complete."
done
