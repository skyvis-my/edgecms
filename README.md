# EdgeCMS Monorepo

A full-stack CMS with React admin dashboard and Elysia API.

## Structure

```
.
├── apps/
│   ├── admin/     # React + Vite + shadcn/ui admin dashboard
│   └── api/       # Elysia + Drizzle ORM backend API
├── package.json   # Root workspace configuration
└── README.md
```

## Getting Started

```bash
# Install dependencies for all workspaces
bun install

# Start all apps in dev mode
bun run dev

# Or start individually
bun run dev:api    # API on http://localhost:3000
bun run dev:admin  # Admin on http://localhost:5173
```

## Scripts

| Command | Description |
|---------|-------------|
| `bun run dev` | Start all apps in development mode |
| `bun run dev:admin` | Start admin dashboard only |
| `bun run dev:api` | Start API server only |
| `bun run build` | Build all apps |
| `bun run check:all` | Run merge-marker, typecheck, test, and lint gates |
| `bun run clean` | Clean all build artifacts |

## Quality Gates

Run the canonical gate before merging:

```bash
bun run check:all
```

Equivalent individual commands:

```bash
bun run typecheck
bun run test:api
bun run test:admin
bun run lint
```

## Tech Stack

- **Admin**: React 19, Vite, Tailwind CSS, shadcn/ui, TanStack Router
- **API**: Elysia, Drizzle ORM, Cloudflare D1/KV/R2, Durable Objects, Queues

## API Environment

Configure these for Phase 1 features (set via `wrangler secret put` / deploy env vars):

- `BETTER_AUTH_SECRET`
- `ENTRA_CLIENT_ID`
- `ENTRA_CLIENT_SECRET`
- `ENTRA_TENANT_ID`
- `QWEN_API_KEY`
- `GEMINI_API_KEY`
- `AI_GATEWAY_URL`
- `AI_GATEWAY_ROUTE_ID` (optional)
- `AI_GATEWAY_GUARDRAILS_PROFILE_ID` (optional)

## Package Manager

This project uses [Bun](https://bun.sh) workspaces.
