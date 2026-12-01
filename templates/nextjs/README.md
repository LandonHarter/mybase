# {{APP_NAME}}

Next.js (App Router) + Prisma + Tailwind v4 + shadcn/ui, backed by the mybase project `{{PROJECT}}`.

## Develop

```sh
bun run db:push   # create the tables from prisma/schema.prisma
bun run dev       # http://localhost:3000
```

Scripts run through `mybase run`, which loads the project's secrets env (`DATABASE_URL` is linked to the project's database) for this directory. Change the project or env with `mybase secrets setup -p {{PROJECT}} -e <env>`.

## Database

- Schema: `prisma/schema.prisma`. Client: `import { db } from "@/lib/db"`.
- `bun run db:push` syncs the schema without migration files (fine while prototyping).
- `bun run db:migrate` (`prisma migrate dev`) needs a shadow database, and project roles can't create databases. Make a second project for it (`mybase project create {{PROJECT}}_shadow`), put its URL in `SHADOW_DATABASE_URL` (`mybase secrets set SHADOW_DATABASE_URL=… -e dev`), then use migrations. `bun run db:deploy` applies them.

## UI

shadcn/ui is set up (`components.json`). Add components with `bunx shadcn@latest add <name>`.

## Deploy on mybase

```sh
mybase hosting enable {{PROJECT}}
mybase secrets link -p {{PROJECT}} -e prod --database
mybase hosting create {{PROJECT}} {{APP_NAME}}
mybase hosting set {{PROJECT}} {{APP_NAME}} --secrets-env prod
bun run deploy
```

The site config is in `mybase.config.ts`. The `Dockerfile` builds a standalone Next.js server.
