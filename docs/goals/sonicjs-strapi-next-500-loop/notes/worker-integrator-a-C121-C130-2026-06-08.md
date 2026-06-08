{
  "goalbuddy_receipt_v1": {
    "result": "done",
    "task_id": "T003",
    "role": "Worker/Integrator A",
    "selected_ids": ["C121", "C122", "C123", "C124", "C125"],
    "summary": "Editorial workflow proof implemented through schema contracts and focused tests: autosave conflict, review transitions, schedule conflict, actor-scoped version restore, and server-only preview token boundary.",
    "changed_files": [
      "packages/schemas/src/editorial-workflow.ts",
      "packages/schemas/src/__tests__/editorial-workflow.test.ts",
      "docs/public/public-api.md"
    ],
    "claim_hygiene": "Contract proof only; no shipped autosave UI, full workflow parity, scheduler integration, destructive restore, or anonymous draft route claim.",
    "memory_action": "none"
  }
}
