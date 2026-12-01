import { existsSync, lstatSync, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { CliError, usageError } from "./output";
import { tarSize, text } from "./oci-push";
import { REPO } from "./update";

export type TemplateSource =
  | { kind: "github"; repo: string; ref: string | null; path: string }
  | { kind: "local"; dir: string };

export interface TemplateFile {
  path: string;
  data: Uint8Array;
  executable: boolean;
}

const LOCAL_SKIP_DIRS = new Set(["node_modules", ".next", ".git", "dist", "out", ".turbo"]);
const BUILTIN = /^[a-z0-9][a-z0-9-]*$/;

export function parseTemplate(spec: string, version: string, cwd = process.cwd()): TemplateSource {
  if (spec.startsWith("gh:")) {
    const [location, ref] = spec.slice(3).split("#", 2) as [string, string | undefined];
    const parts = location.split("/").filter(Boolean);
    if (parts.length < 2) throw usageError(`--template gh:<owner>/<repo>[/path][#ref], got "${spec}"`);
    return { kind: "github", repo: `${parts[0]}/${parts[1]}`, ref: ref || null, path: parts.slice(2).join("/") };
  }
  const local = spec.startsWith("~/") ? join(homedir(), spec.slice(2)) : resolve(cwd, spec);
  if (spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("~/") || !BUILTIN.test(spec)) {
    if (!existsSync(local) || !statSync(local).isDirectory()) throw usageError(`no template directory at ${local}`);
    return { kind: "local", dir: local };
  }
  return { kind: "github", repo: REPO, ref: `v${version}`, path: `templates/${spec}` };
}

export function describeTemplate(source: TemplateSource): string {
  if (source.kind === "local") return source.dir;
  return `gh:${source.repo}${source.path ? `/${source.path}` : ""}${source.ref ? `#${source.ref}` : ""}`;
}

export function safePath(name: string): string | null {
  if (name.startsWith("/") || name.includes("\\") || /^[a-zA-Z]:/.test(name)) return null;
  const parts = name.split("/").filter((p) => p && p !== ".");
  if (parts.length === 0 || parts.some((p) => p === "..")) return null;
  return parts.join("/");
}

export function untar(bytes: Uint8Array, prefix: string): TemplateFile[] {
  const files: TemplateFile[] = [];
  const want = prefix.replace(/^\/+|\/+$/g, "");
  let at = 0;
  let longName: string | null = null;
  while (at + 512 <= bytes.length) {
    const h = bytes.subarray(at, at + 512);
    if (h.every((b) => b === 0)) break;
    const size = tarSize(h.subarray(124, 136));
    const type = String.fromCharCode(h[156]!);
    const pre = text(h.subarray(345, 500));
    const raw = longName ?? (pre ? `${pre}/${text(h.subarray(0, 100))}` : text(h.subarray(0, 100)));
    const body = at + 512;
    const data = bytes.subarray(body, body + size);
    at = body + Math.ceil(size / 512) * 512;
    if (type === "L") {
      longName = text(data);
      continue;
    }
    if (type === "x") {
      longName = /\d+ path=([^\n]*)\n/.exec(new TextDecoder().decode(data))?.[1] ?? null;
      continue;
    }
    longName = null;
    if (type === "g" || type === "5") continue;
    const stripped = raw.replace(/^\.\//, "").split("/").slice(1).join("/");
    if (want && stripped !== want && !stripped.startsWith(`${want}/`)) continue;
    const rel = want ? stripped.slice(want.length + 1) : stripped;
    if (!rel) continue;
    const path = safePath(rel);
    if (!path) throw new CliError(`template has an unsafe path: ${raw}`);
    if (type === "1" || type === "2") throw new CliError(`template has a link, which isn't supported: ${path}`);
    if (type !== "0" && type !== "\0" && type !== "7") continue;
    const mode = parseInt(text(h.subarray(100, 108)).trim() || "0", 8);
    files.push({ path, data: new Uint8Array(data), executable: (mode & 0o111) !== 0 });
  }
  return files;
}

async function fetchGithub(source: Extract<TemplateSource, { kind: "github" }>): Promise<TemplateFile[]> {
  const url = `https://api.github.com/repos/${source.repo}/tarball${source.ref ? `/${encodeURIComponent(source.ref)}` : ""}`;
  const headers: Record<string, string> = { "user-agent": "mybase-cli", accept: "application/vnd.github+json" };
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(url, { headers }).catch(() => {
    throw new CliError("can't reach api.github.com to download the template");
  });
  if (res.status === 404) throw new CliError(`template not found: ${describeTemplate(source)} (private repos need GITHUB_TOKEN)`, 4);
  if (!res.ok) throw new CliError(`downloading the template failed: ${res.status} ${res.statusText}`);
  const files = untar(Bun.gunzipSync(new Uint8Array(await res.arrayBuffer())), source.path);
  if (files.length === 0) throw new CliError(`no files at ${source.path || "the repo root"} in ${describeTemplate(source)}`, 4);
  return files;
}

function skipLocal(name: string, isDir: boolean): boolean {
  if (isDir) return LOCAL_SKIP_DIRS.has(name);
  if (name === ".env.example") return false;
  return name === ".env" || name.startsWith(".env.") || name.endsWith(".tsbuildinfo") || name === "next-env.d.ts" || name === ".DS_Store";
}

async function gitFiles(dir: string): Promise<string[] | null> {
  const proc = Bun.spawn(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "."], { cwd: dir, stdout: "pipe", stderr: "ignore" });
  const out = await new Response(proc.stdout).text();
  if ((await proc.exited) !== 0) return null;
  return out.split("\0").filter(Boolean);
}

async function readFile(dir: string, rel: string): Promise<TemplateFile | null> {
  const full = join(dir, rel);
  if (!existsSync(full)) return null;
  const stat = lstatSync(full);
  if (stat.isSymbolicLink()) throw new CliError(`template has a link, which isn't supported: ${rel}`);
  if (!stat.isFile()) return null;
  return { path: rel.split("\\").join("/"), data: new Uint8Array(await Bun.file(full).arrayBuffer()), executable: (stat.mode & 0o111) !== 0 };
}

async function readLocal(dir: string): Promise<TemplateFile[]> {
  const tracked = await gitFiles(dir);
  const names: string[] = [];
  if (tracked) {
    names.push(...tracked.filter((rel) => !rel.split("/").some((part, i, all) => skipLocal(part, i < all.length - 1))));
  } else {
    const walk = async (current: string) => {
      for (const entry of await readdir(current, { withFileTypes: true })) {
        if (skipLocal(entry.name, entry.isDirectory())) continue;
        const full = join(current, entry.name);
        if (entry.isDirectory()) await walk(full);
        else names.push(relative(dir, full));
      }
    };
    await walk(dir);
  }
  const files: TemplateFile[] = [];
  for (const rel of names) {
    const file = await readFile(dir, rel);
    if (file) files.push(file);
  }
  return files;
}

export async function fetchTemplate(source: TemplateSource): Promise<TemplateFile[]> {
  return source.kind === "local" ? readLocal(source.dir) : fetchGithub(source);
}
