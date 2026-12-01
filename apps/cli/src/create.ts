import {
  HOSTING_SITE_PATTERN,
  MYBASE_VERSION,
  PROJECT_NAME_PATTERN,
  SERVICES,
  type CreateProjectResponse,
  type LinkService,
  type Project,
  type ServiceId,
} from "@mybase/shared";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { agentInit } from "./agent";
import { api } from "./api";
import { saveDirSetup } from "./config";
import { flagString, need, parseArgs } from "./cron";
import { CliError, jsonMode, print, usageError } from "./output";
import { expandShortFlags, postLink } from "./secrets";
import { enableService } from "./service-enable";
import { describeTemplate, fetchTemplate, parseTemplate, safePath, type TemplateFile } from "./template-fetch";

export const createUsage = `  create <dir> [-p <project>] [--template nextjs | gh:<owner>/<repo>[/path][#ref] | <local dir>]
                                 Start an app from a template, wired to a project: turns on the
                                 services it needs, links DATABASE_URL into a secrets env, saves the
                                 directory setup for \`mybase run\`, writes agent files (agent init),
                                 runs git init, and installs dependencies. Default template: nextjs
                                 (Next.js + Prisma + Tailwind + shadcn/ui), at this CLI's version
    [--create]                   Create the project if it doesn't exist (asked in a terminal)
    [-e <env>]                   Secrets env to link and use (default dev)
    [--key]                      Also make a project-limited API key for agents (.env.local)
    [--no-link] [--no-agent] [--no-git] [--no-install]  Skip those steps`;

export const MANIFEST = "mybase.template.json";

export interface TemplateManifest {
  description?: string;
  services?: ServiceId[];
  links?: Partial<Record<LinkService, string | true>>;
  replace?: string[];
  next?: string[];
}

const LINK_SERVICES: LinkService[] = ["database", "cache", "storage", "api"];
const SERVICE_IDS = new Set<string>(SERVICES.map((s) => s.id));

export function parseManifest(raw: string | null): TemplateManifest {
  if (raw === null) return {};
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new CliError(`${MANIFEST} in the template isn't valid JSON`);
  }
  const m = (data ?? {}) as TemplateManifest;
  const strings = (v: unknown, what: string) => {
    if (v === undefined) return;
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new CliError(`${MANIFEST}: ${what} must be a list of strings`);
  };
  strings(m.services, "services");
  strings(m.replace, "replace");
  strings(m.next, "next");
  for (const s of m.services ?? []) if (!SERVICE_IDS.has(s)) throw new CliError(`${MANIFEST}: unknown service "${s}"`);
  for (const [s, as] of Object.entries(m.links ?? {})) {
    if (!LINK_SERVICES.includes(s as LinkService)) throw new CliError(`${MANIFEST}: links.${s} isn't one of ${LINK_SERVICES.join(", ")}`);
    if (as !== true && (typeof as !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(as))) throw new CliError(`${MANIFEST}: links.${s} must be a key name or true`);
  }
  return m;
}

export function appNameFor(dir: string): string {
  const name = basename(dir).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
  return HOSTING_SITE_PATTERN.test(name) ? name : "app";
}

export function fillTemplate(files: TemplateFile[], manifest: TemplateManifest, values: Record<string, string>): TemplateFile[] {
  const replace = new Set((manifest.replace ?? []).map((p) => safePath(p)).filter(Boolean));
  return files
    .filter((f) => f.path !== MANIFEST)
    .map((f) => {
      if (!replace.has(f.path)) return f;
      let content = new TextDecoder().decode(f.data);
      for (const [name, value] of Object.entries(values)) content = content.replaceAll(`{{${name}}}`, value);
      return { ...f, data: new TextEncoder().encode(content) };
    });
}

function progress(line: string) {
  if (!jsonMode) console.error(line);
}

function ask(question: string): boolean {
  if (jsonMode || !process.stdin.isTTY) return false;
  const answer = prompt(`${question} [Y/n]`);
  return !answer?.trim() || /^y/i.test(answer.trim());
}

async function chooseProject(flag: string | undefined, appName: string): Promise<string> {
  if (flag) return flag;
  const suggestion = appName.replace(/-/g, "_").replace(/^[^a-z]+/, "");
  if (!jsonMode && process.stdin.isTTY) {
    const answer = prompt(`mybase project${PROJECT_NAME_PATTERN.test(suggestion) ? ` [${suggestion}]` : ""}:`)?.trim();
    const name = answer || suggestion;
    if (name) return name;
  }
  throw usageError("which project? Pass --project <name> (--create makes it if it doesn't exist)");
}

async function emptyOrMissing(dir: string): Promise<boolean> {
  if (!existsSync(dir)) return true;
  try {
    return (await readdir(dir)).length === 0;
  } catch {
    return false;
  }
}

async function spawnQuiet(cmd: string[], cwd: string): Promise<boolean> {
  try {
    const child = Bun.spawn(cmd, { cwd, stdin: "ignore", stdout: jsonMode ? "ignore" : 2, stderr: jsonMode ? "ignore" : "inherit" });
    return (await child.exited) === 0;
  } catch {
    return false;
  }
}

async function insideGitRepo(dir: string): Promise<boolean> {
  try {
    const child = Bun.spawn(["git", "rev-parse", "--is-inside-work-tree"], { cwd: dir, stdout: "ignore", stderr: "ignore" });
    return (await child.exited) === 0;
  } catch {
    return false;
  }
}

function installCommand(): string[] | null {
  if (Bun.which("bun")) return ["bun", "install"];
  if (Bun.which("npm")) return ["npm", "install"];
  return null;
}

async function appendEnv(dir: string, key: string, value: string) {
  const path = join(dir, ".env");
  const file = Bun.file(path);
  const existing = (await file.exists()) ? await file.text() : "";
  await Bun.write(path, `${existing}${existing && !existing.endsWith("\n") ? "\n" : ""}${key}=${value}\n`);
  await chmod(path, 0o600);
}

export async function create(args: string[]) {
  const { positional, flags } = parseArgs(expandShortFlags(args));
  const dirArg = need(positional[0], "directory (mybase create <dir>)");
  const dir = resolve(dirArg);
  if (!(await emptyOrMissing(dir))) throw usageError(`${dir} exists and isn't empty`);
  const appName = appNameFor(dir);
  const project = await chooseProject(flagString(flags, "project"), appName);
  if (!PROJECT_NAME_PATTERN.test(project)) throw usageError(`project names are 3-40 characters: a-z, 0-9, _ (starting with a letter), got "${project}"`);
  const env = flagString(flags, "env") ?? "dev";
  const yes = flags.has("yes");

  const spec = flagString(flags, "template") ?? "nextjs";
  let source = parseTemplate(spec, MYBASE_VERSION);
  progress(`${source.kind === "local" ? "Copying" : "Downloading"} template ${describeTemplate(source)}…`);
  let raw: TemplateFile[];
  try {
    raw = await fetchTemplate(source);
  } catch (err) {
    if (source.kind !== "github" || source.ref !== `v${MYBASE_VERSION}` || spec.startsWith("gh:") || (err as CliError).exitCode !== 4) throw err;
    source = { ...source, ref: null };
    progress(`Template "${spec}" isn't in v${MYBASE_VERSION}; using the newest one (${describeTemplate(source)})…`);
    raw = await fetchTemplate(source);
  }
  const manifestFile = raw.find((f) => f.path === MANIFEST);
  const manifest = parseManifest(manifestFile ? new TextDecoder().decode(manifestFile.data) : null);

  const projects = await api<Project[]>("/projects");
  let existing = projects.find((p) => p.name === project) ?? null;
  let created: CreateProjectResponse | null = null;
  if (!existing) {
    if (!flags.has("create") && !ask(`Project "${project}" doesn't exist. Create it?`)) {
      throw usageError(`no project "${project}". Pass --create to make it, or pick one: ${projects.map((p) => p.name).join(", ") || "(none yet)"}`);
    }
    progress(`Creating project "${project}"…`);
    created = await api<CreateProjectResponse>("/projects", { method: "POST", body: JSON.stringify({ name: project }) });
    existing = created;
  }

  const files = fillTemplate(raw, manifest, { PROJECT: project, APP_NAME: appName });
  await mkdir(dir, { recursive: true });
  for (const f of files) {
    const path = join(dir, f.path);
    await mkdir(dirname(path), { recursive: true });
    await Bun.write(path, f.data);
    if (f.executable) await chmod(path, 0o755);
  }
  progress(`Wrote ${files.length} files to ${relative(process.cwd(), dir) || "."}`);

  const notes: string[] = [];
  const enabled: ServiceId[] = [];
  const linked: Record<string, string> = {};
  let envFile = false;
  let dirSetup = false;

  if (!flags.has("no-link")) {
    const on = new Set<ServiceId>(existing.services);
    let secretsOk = true;
    for (const id of manifest.services ?? []) {
      if (on.has(id)) continue;
      try {
        await enableService(project, id, new Map([["no-link", true]]));
        enabled.push(id);
        on.add(id);
        progress(`Turned on ${id}`);
      } catch (err) {
        if (id === "secrets") secretsOk = false;
        notes.push(`Couldn't turn on ${id}: ${(err as Error).message}`);
      }
    }
    const links = Object.entries(manifest.links ?? {}) as [LinkService, string | true][];
    if (links.length > 0 && !on.has("secrets")) secretsOk = false;
    for (const [service, as] of links) {
      if (!secretsOk) break;
      try {
        const result = await postLink(project, env, { services: [service], as: as === true ? undefined : as }, yes || created !== null);
        for (const key of Object.keys(result.links)) linked[key] = service;
        if (result.rotated.length && !created) notes.push(`Rotated ${result.rotated.join(", ")} credentials for "${project}": apps using the old ones need the linked env now.`);
      } catch (err) {
        secretsOk = false;
        notes.push(`Couldn't link ${service} into "${env}": ${(err as Error).message}`);
      }
    }
    if (secretsOk && on.has("secrets")) {
      await saveDirSetup(dir, { project, env });
      dirSetup = true;
      if (Object.keys(linked).length) progress(`Linked ${Object.keys(linked).join(", ")} in secrets env "${env}"`);
    } else if (created && manifest.links?.database) {
      const key = manifest.links.database === true ? "DATABASE_URL" : manifest.links.database;
      await appendEnv(dir, key, created.credentials.database.url);
      envFile = true;
      notes.push(`Secrets aren't available, so ${key} went into .env (gitignored). Load it yourself, or turn on secrets and run: mybase secrets link -p ${project} -e ${env} --database --as ${key}`);
    } else if (links.length > 0) {
      notes.push(`Link the template's keys yourself (this rotates credentials mybase doesn't hold yet): ${links.map(([s, as]) => `mybase secrets link -p ${project} -e ${env} --${s}${as === true ? "" : ` --as ${as}`}`).join("; ")}`);
    }
  }

  let git = false;
  if (!flags.has("no-git") && !(await insideGitRepo(dirname(dir)))) {
    git = await spawnQuiet(["git", "init", "-q"], dir);
    if (!git) notes.push("git init failed (is git installed?)");
  }

  let agent: string[] = [];
  if (!flags.has("no-agent")) {
    try {
      const result = await agentInit(dir, project, { key: flags.has("key") });
      agent = result.written;
      notes.push(...result.notes.filter((n) => !n.startsWith("The MCP entry")));
      if (!flags.has("key")) notes.push(`The .mcp.json entry reads MYBASE_API_KEY. Make one with: mybase agent init --key --dir ${dirArg}`);
    } catch (err) {
      notes.push(`Agent setup failed: ${(err as Error).message}. Run it later: mybase agent init --project ${project} --dir ${dirArg}`);
    }
  }

  let installed = false;
  if (!flags.has("no-install")) {
    const cmd = installCommand();
    if (!cmd) notes.push("Neither bun nor npm is on PATH; install dependencies yourself.");
    else {
      progress(`Installing dependencies (${cmd.join(" ")})…`);
      installed = await spawnQuiet(cmd, dir);
      if (!installed) notes.push(`${cmd.join(" ")} failed; run it again in ${dirArg}.`);
    }
  }

  if (git) {
    const committed = (await spawnQuiet(["git", "add", "-A"], dir)) && (await spawnQuiet(["git", "commit", "-q", "-m", "Initial commit from mybase create"], dir));
    if (!committed) notes.push("git commit failed (set user.name and user.email); the files are staged.");
  }

  const next = [`cd ${dirArg}`, ...(manifest.next ?? [])];
  print(
    {
      dir,
      project,
      projectCreated: created !== null,
      template: describeTemplate(source),
      files: files.length,
      enabled,
      env: dirSetup ? env : null,
      linked,
      envFile,
      agent,
      git,
      installed,
      notes,
      next,
    },
    () => {
      console.log(`\nCreated ${appName} in ${dir} (project "${project}"${created ? ", new" : ""}).`);
      if (Object.keys(linked).length) console.log(`Secrets env "${env}" holds ${Object.keys(linked).join(", ")}; \`mybase run\` in this directory uses it.`);
      if (agent.length) console.log(`Agent files: ${agent.join(", ")}`);
      for (const n of notes) console.log(`\n${n}`);
      console.log(`\nNext:\n${next.map((n) => `  ${n}`).join("\n")}`);
    },
  );
}
