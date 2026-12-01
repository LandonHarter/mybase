#!/usr/bin/env bun
import type { CreateProjectResponse, Project } from "@mybase/shared";
import { agent, agentUsage } from "./agent";
import { analytics, analyticsUsage } from "./analytics";
import { api } from "./api";
import { alerts, alertsUsage } from "./alerts";
import { audit, auditUsage } from "./audit";
import { auth, authUsage } from "./auth";
import { cache, cacheUsage } from "./cache";
import { captcha, captchaUsage } from "./captcha";
import { context, contextUsage } from "./context";
import { create, createUsage } from "./create";
import { confirm, CliError, jsonMode, ownArgs, print, usageError } from "./output";
import { cron, cronUsage, need } from "./cron";
import { docs, docsUsage } from "./docs";
import { doctor, doctorUsage } from "./doctor";
import { deploy, hosting, hostingUsage } from "./hosting";
import { mcp, mcpUsage } from "./mcp";
import { queue, queueUsage } from "./queue";
import { vector, vectorUsage } from "./vector";
import { ai, aiUsage } from "./ai";
import { memory, memoryUsage } from "./memory";
import { ratelimit, ratelimitUsage } from "./ratelimit";
import { realtime, realtimeUsage } from "./realtime";
import { registry, registryUsage } from "./registry";
import { run, runUsage } from "./run";
import { db, dbUsage } from "./db-proxy";
import { database, databaseUsage } from "./database";
import { search, searchUsage } from "./search";
import { sandbox, sandboxUsage } from "./sandbox";
import { secrets, secretsUsage } from "./secrets";
import { server, serverUsage } from "./server";
import { token, tokenUsage } from "./token";
import { update, updateUsage } from "./update";
import { users, usersUsage } from "./users";
import { email, emailUsage } from "./email";

export const projectUsage = `  project create <name>          Create a new project (database + storage bucket)
  project list                   List projects
  project delete <name> [--yes]  Delete a project, its database, and all its files`;

/** Usage per command, for `mybase help <command>` and docs/cli.md. */
export const USAGE: Record<string, string> = {
  auth: authUsage,
  server: serverUsage,
  update: updateUsage,
  token: tokenUsage,
  project: projectUsage,
  create: createUsage,
  context: contextUsage,
  doctor: doctorUsage,
  audit: auditUsage,
  alerts: alertsUsage,
  docs: docsUsage,
  mcp: mcpUsage,
  agent: agentUsage,
  cron: cronUsage,
  analytics: analyticsUsage,
  cache: cacheUsage,
  ratelimit: ratelimitUsage,
  queue: queueUsage,
  search: searchUsage,
  sandbox: sandboxUsage,
  secrets: secretsUsage,
  database: databaseUsage,
  db: dbUsage,
  vector: vectorUsage,
  ai: aiUsage,
  memory: memoryUsage,
  users: usersUsage,
  captcha: captchaUsage,
  realtime: realtimeUsage,
  registry: registryUsage,
  hosting: hostingUsage,
  email: emailUsage,
  run: runUsage,
};

export const GLOBAL_FLAGS = `  --json                         Print results as JSON (errors too, on stderr)
  --yes                          Skip confirmations (required without a terminal)
  MYBASE_API_URL, MYBASE_TOKEN   Override the saved server and token
  Exit codes: 0 ok, 1 failure, 2 usage, 3 not signed in / bad token, 4 not found`;

const usage = `Usage: mybase <command> [--json]

Commands:
${Object.values(USAGE).join("\n")}
  help [<command>]               Show this message, or one command's

Flags:
${GLOBAL_FLAGS}`;

async function main(args: string[]) {
  const [command, sub, ...rest] = args;

  if (command === "help" && sub) {
    const key = ["login", "logout", "whoami", "version"].includes(sub) ? "auth" : sub;
    if (USAGE[key]) return console.log(USAGE[key]);
  }
  if (command && (await auth(command, args.slice(1)))) return;
  if (command === "docs" && (await docs(args.slice(1)))) return;
  if (command === "context" && (await context(args.slice(1)))) return;
  if (command === "mcp" && (await mcp(args.slice(1)))) return;
  if (command === "agent" && sub && (await agent(sub, rest))) return;
  if (command === "create") return create(args.slice(1));
  if (command === "run") return run(args.slice(1));
  if (command === "update") return update(args.slice(1));
  if (command === "doctor") return doctor(args.slice(1));
  if (command === "audit") return audit(args.slice(1));
  if (command === "alerts") return alerts(args.slice(1));
  if (command === "sandbox" && sub && await sandbox(sub,rest)) return;

  if (command === "project" && sub === "create") {
    const name = need(rest[0], "project name");
    const project = await api<CreateProjectResponse>("/projects", {
      method: "POST",
      body: JSON.stringify({ name }),
    });
    const { database, storage } = project.credentials;
    if (jsonMode) return print(project, () => {});
    console.log(`Created project "${project.name}"\n`);
    console.log(`Postgres:\n  ${database.url}\n`);
    console.log("Storage (S3):");
    console.log(`  endpoint           ${storage.endpoint}`);
    console.log(`  region             ${storage.region}`);
    console.log(`  bucket             ${storage.bucket}`);
    console.log(`  access key id      ${storage.accessKeyId}`);
    console.log(`  secret access key  ${storage.secretAccessKey}`);
    console.log(`  public URL         ${storage.publicUrl}<key>  (objects under public/ only)\n`);
    console.log("Save these now. The password and secret key aren't stored, so they can't be shown again.");
    return;
  }

  if (command === "project" && sub === "list") {
    const projects = await api<Project[]>("/projects");
    print(projects, () => {
      if (projects.length === 0) console.log("No projects yet.");
      for (const p of projects) console.log(`${p.name}\t${p.storage?.bucket ?? "(no storage)"}\t${p.createdAt}`);
    });
    return;
  }

  if (command === "project" && sub === "delete") {
    const name = need(rest.find((a) => !a.startsWith("-")), "project name");
    confirm(rest.includes("--yes"), `This permanently deletes project "${name}": its database, its storage bucket, and every file in it.`, name, "the project name");
    await api(`/projects/${name}`, { method: "DELETE" });
    print({ deleted: name }, () => console.log(`Deleted project "${name}"`));
    return;
  }

  if (command === "server" && sub) {
    if (await server(sub, rest)) return;
  }

  if (command === "token" && sub) {
    if (await token(sub, rest)) return;
  }

  if (command === "cron" && sub) {
    if (await cron(sub, rest)) return;
  }

  if (command === "analytics" && sub) {
    if (await analytics(sub, rest)) return;
  }

  if (command === "cache" && sub) {
    if (await cache(sub, rest)) return;
  }

  if (command === "ratelimit" && sub) {
    if (await ratelimit(sub, rest)) return;
  }

  if (command === "queue" && sub) {
    if (await queue(sub, rest)) return;
  }

  if (command === "search" && sub) {
    if (await search(sub, rest)) return;
  }

  if (command === "database" && sub) {
    if (await database(sub, rest)) return;
  }
  if (command === "db" && sub) {
    if (await db(sub, rest)) return;
  }
  if (command === "secrets" && sub) {
    if (await secrets(sub, rest)) return;
  }

  if (command === "ai" && sub && (await ai(sub, rest))) return;
  if (command === "memory" && sub && (await memory(sub, rest))) return;
  if (command === "vector" && sub) {
    if (await vector(sub, rest)) return;
  }

  if (command === "users" && sub) {
    if (await users(sub, rest)) return;
  }

  if (command === "captcha" && sub) {
    if (await captcha(sub, rest)) return;
  }

  if (command === "realtime" && sub) {
    if (await realtime(sub, rest)) return;
  }

  if (command === "registry" && sub) {
    if (await registry(sub, rest)) return;
  }

  if (command === "hosting" && sub) {
    if (await hosting(sub, rest)) return;
  }

  if (command === "email" && sub) {
    if (await email(sub, rest)) return;
  }

  if (command === "deploy") return deploy(args.slice(1));

  if (command && command !== "help") throw usageError(`unknown command: mybase ${args.filter((a) => !a.startsWith("-")).slice(0, 2).join(" ")}\n\n${usage}`);
  console.log(usage);
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const own = ownArgs(args);
  main([...own.filter((a) => a !== "--json"), ...args.slice(own.length)]).catch((err: Error) => {
    const code = err instanceof CliError ? err.exitCode : 1;
    if (jsonMode) console.error(JSON.stringify({ error: err.message.split("\n\n")[0], status: err instanceof CliError ? (err.status ?? null) : null, exitCode: code }));
    else console.error(`error: ${err.message}`);
    process.exit(code);
  });
}
