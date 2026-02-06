#!/bin/bash
STATUS_FILE=".apm/phase-status.json"

# If no status file, allow stop (not in APM mode)
if [ ! -f "$STATUS_FILE" ]; then
  exit 0
fi

CURRENT_STATUS=$(jq -r '.current_status' "$STATUS_FILE")

# If phase is marked complete or idle, allow stop
if [ "$CURRENT_STATUS" = "phase_complete" ] || [ "$CURRENT_STATUS" = "idle" ]; then
  exit 0
fi

# Phase still running — push Claude to continue
PHASE=$(jq -r '.next_phase' "$STATUS_FILE")
echo "Phase $PHASE has incomplete tasks. Continue dispatching the next batch." >&2
exit 2
