# Client Status Projection Contract (`task-os.client-status.v1`)

Task OS projects verified progress back to external client portals and UI blocks over a narrow, prose-free, fail-closed JSON contract. Consumers never touch Task OS's SQLite database directly.

## Schema (`task-os.client-status.v1`)

```json
{
  "schema": "task-os.client-status.v1",
  "house": "example-house",
  "source": "client",
  "generated_at": "2026-12-25T07:15:00.000Z",
  "items": [
    {
      "external_id": "case-2026-001",
      "work_id": "T-42",
      "stage": "built",
      "evidence_at": "2026-12-24T18:10:00.000Z",
      "evidence_kind": "merged_pr",
      "evidence_refs": ["org/repo!511"],
      "issue_refs": ["org/repo#507"]
    }
  ],
  "skipped": {
    "private": 1,
    "never_pattern": 0,
    "not_progressed": 12,
    "invalid_fence": 0
  }
}
```

## Hard Guarantees

1. **Prose-free by construction:** Items contain ONLY `external_id`, `work_id`, `stage`, `evidence_at`, `evidence_kind`, sanitized `evidence_refs`, and canonical `issue_refs`. Internal titles, chat quotes, agent names, thread IDs, and repo paths are never emitted.
2. **Fail-closed privacy fence:** Any work marked `private: true` (on the work or any joined place), matching any `house.privacy.never` / source `never` / projection `never_regex` pattern, or evaluated under an invalid regex is dropped before serialization.
3. **Strict proof ladder (never overclaims "live"):**
   - `working`: active non-expired claim/lease, open pull request, or running non-client place.
   - `built`: merged pull request or verified (`ok === 1`) commit/PR/file/command/URL proof. Unverified chat rumors or unproved `done` marks never emit `built`.
   - `live_verified`: verified (`ok === 1`) `deploy` proof only. Downstream client portals still verify live server release hashes independently before showing "Live" to a client.
4. **Monotonicity & idempotency:** Producers hash `{ schema, house, source, items }` so unchanged projections skip delivery; consumers reject evidence older than a case's open or client-reopen timestamp and never overwrite manual owner copy or explicit `--no-built` / `--no-working` overrides.

## House Configuration

```json
{
  "projections": [
    {
      "id": "client-portal",
      "source": "client",
      "prefix": "client:",
      "run": ["your-portal-cli", "project", "--from", "-"],
      "enabled": true
    }
  ]
}
```

## Entry Points

- **CLI (dry-run by default):** `task-os project [--send] [--force] [--id <id>] [--json]`
- **Gather loop:** Runs enabled projections automatically at the end of clean `task-os gather` rounds (no-op when digest is unchanged).
- **MCP (read-only):** `client_status` tool returns `task-os.client-status.v1` JSON directly for UI blocks and decoupled consumers.
