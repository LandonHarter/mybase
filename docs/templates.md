---
title: App templates
summary: Start a new app wired to a mybase project with `mybase create`, and make your own templates.
section: Start here
order: 5
---

# App templates

`mybase create` starts a new app from a template and connects it to a project in one step:

```sh
mybase create my-app --project shop --create
cd my-app
bun run db:push
bun run dev
```

It:

1. Downloads the template (or copies it from a local directory) into `my-app/`, filling in the project and app names.
2. Creates the project if `--create` is passed (in a terminal it asks instead).
3. Turns on the services the template needs and links its keys into a [secrets](secrets.md) env (`dev` unless `-e <env>`). For the Next.js template, that means `DATABASE_URL` linked to the project's database.
4. Saves the directory setup, so `mybase run` in the app needs no `-p`/`-e` flags.
5. Writes agent files (`AGENTS.md`, a Claude skill, `.mcp.json`), like `mybase agent init`. `--key` also makes a project-limited API key in `.env.local`.
6. Runs `git init`, installs dependencies (bun, else npm), and makes the first commit.

Skip steps with `--no-link`, `--no-agent`, `--no-git`, `--no-install`. Linking a project mybase doesn't hold credentials for rotates them, so pass `--yes` without a terminal (a project made with `--create` never asks).

If secrets aren't available on the server (`MYBASE_SECRETS_KEY` unset), a new project's `DATABASE_URL` goes into `.env` instead.

## Built-in templates

| Name | What's in it |
|------|--------------|
| `nextjs` (default) | Next.js (App Router) + Prisma 7 (`@prisma/adapter-pg`) + Tailwind v4 + shadcn/ui, standalone output, a Dockerfile for `mybase deploy`, and an example notes page |

Built-in templates live in [`templates/`](https://github.com/LandonHarter/mybase/tree/master/templates) in the mybase repo. The CLI downloads the one from its own release tag, so the template matches the SDK and CLI. If that tag has no such template, it uses the newest one on the default branch.

### Next.js template notes

- Every script that touches the database runs through `mybase run` (`bun run dev`, `db:push`, `db:migrate`, `db:studio`), which gets `DATABASE_URL` from the secrets env.
- `prisma migrate dev` needs a shadow database, and project roles can't create databases. Make a second project and set `SHADOW_DATABASE_URL` to its URL, or use `db:push` while prototyping.
- Prisma 7 needs Node.js 22.12 or newer.
- Deploy: `mybase hosting enable <project>`, `mybase secrets link -p <project> -e prod --database`, `mybase hosting create <project> <site>`, `mybase hosting set <project> <site> --secrets-env prod`, then `bun run deploy`. The site name is the app directory's name (in `mybase.config.ts`).

## Other templates

`--template` takes:

- A built-in name: `--template nextjs`
- A GitHub repo, optionally a folder and a ref: `--template gh:owner/repo`, `gh:owner/repo/templates/web#main`. Private repos need `GITHUB_TOKEN` (or `GH_TOKEN`).
- A local directory: `--template ./my-template`, `~/templates/web`. In a git repo, only files git would track are copied; elsewhere, `node_modules`, `.next`, `.git`, `dist`, and `.env*` (except `.env.example`) are skipped.

Symlinks and paths that leave the template folder are refused.

## Making a template

A template is a normal app folder: run it and edit it like any app. To change what `mybase create` does with it, add `mybase.template.json` at its root (it isn't copied into the new app):

```json
{
  "description": "Next.js + Prisma + Tailwind + shadcn/ui",
  "services": ["secrets"],
  "links": { "database": "DATABASE_URL" },
  "replace": ["package.json", "mybase.config.ts", "README.md"],
  "next": ["bun run db:push", "bun run dev"]
}
```

| Field | Meaning |
|-------|---------|
| `services` | Optional services to turn on (ids from `mybase context`, e.g. `secrets`, `cache`, `queue`) |
| `links` | Keys to link into the secrets env: `database`, `cache`, `storage`, or `api` → a key name, or `true` for the default name (`DATABASE_URL`, `REDIS_URL`, `S3_*`, `MYBASE_URL` + `MYBASE_API_KEY`) |
| `replace` | Files where `{{PROJECT}}` (project name) and `{{APP_NAME}}` (directory name as a site name) are filled in. Other files are copied as they are |
| `next` | Commands printed as next steps |

Test a template before publishing it with `mybase create /tmp/try --project <p> --template ./path/to/template`.

## Agent notes

- Use `mybase create <dir> --project <p> --json --yes` for machine-readable output; the result lists `linked` keys, `notes` (steps that need a follow-up), and `next` commands.
- Without a terminal, `--project` is required, and the command refuses to create a missing project unless `--create` is passed.
- The target directory must be missing or empty.
- Run database tooling through `mybase run` in the new app; don't copy `DATABASE_URL` into files.
