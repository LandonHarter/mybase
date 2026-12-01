import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appNameFor, fillTemplate, parseManifest } from "./create";
import { fetchTemplate, parseTemplate, safePath, untar } from "./template-fetch";

function header(name: string, size: number, type: string, mode = 0o644): Uint8Array {
  const h = new Uint8Array(512);
  const enc = new TextEncoder();
  h.set(enc.encode(name).subarray(0, 100), 0);
  h.set(enc.encode(`${mode.toString(8).padStart(7, "0")}\0`), 100);
  h.set(enc.encode(`${size.toString(8).padStart(11, "0")}\0`), 124);
  h[156] = type.charCodeAt(0);
  h.set(enc.encode("ustar\0"), 257);
  return h;
}

function tar(entries: { name: string; body?: string; type?: string; mode?: number }[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const e of entries) {
    const body = new TextEncoder().encode(e.body ?? "");
    parts.push(header(e.name, body.length, e.type ?? "0", e.mode));
    const padded = new Uint8Array(Math.ceil(body.length / 512) * 512);
    padded.set(body);
    parts.push(padded);
  }
  parts.push(new Uint8Array(1024));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const decode = (b: Uint8Array) => new TextDecoder().decode(b);

describe("parseTemplate", () => {
  test("built-in name → this repo at the version tag", () => {
    expect(parseTemplate("nextjs", "1.2.3", "/nowhere")).toEqual({ kind: "github", repo: "landonharter/mybase", ref: "v1.2.3", path: "templates/nextjs" });
  });
  test("gh: with path and ref", () => {
    expect(parseTemplate("gh:me/tpl/apps/web#main", "1.0.0")).toEqual({ kind: "github", repo: "me/tpl", ref: "main", path: "apps/web" });
    expect(parseTemplate("gh:me/tpl", "1.0.0")).toEqual({ kind: "github", repo: "me/tpl", ref: null, path: "" });
  });
  test("gh: needs owner and repo", () => {
    expect(() => parseTemplate("gh:me", "1.0.0")).toThrow();
  });
  test("local path must exist", () => {
    expect(() => parseTemplate("./does-not-exist", "1.0.0", tmpdir())).toThrow();
  });
});

describe("safePath", () => {
  test("rejects escapes", () => {
    expect(safePath("../x")).toBeNull();
    expect(safePath("a/../../x")).toBeNull();
    expect(safePath("/etc/passwd")).toBeNull();
    expect(safePath("C:/x")).toBeNull();
    expect(safePath("a\\b")).toBeNull();
    expect(safePath("./a//b")).toBe("a/b");
  });
});

describe("untar", () => {
  test("keeps only the subfolder, strips the top dir, skips dirs and pax globals", () => {
    const bytes = tar([
      { name: "pax_global_header", type: "g", body: "52 comment=abc\n" },
      { name: "repo-abc/", type: "5" },
      { name: "repo-abc/README.md", body: "root" },
      { name: "repo-abc/templates/nextjs/", type: "5" },
      { name: "repo-abc/templates/nextjs/package.json", body: "{}" },
      { name: "repo-abc/templates/nextjs/bin/run.sh", body: "#!/bin/sh", mode: 0o755 },
      { name: "repo-abc/templates/nextjs-old/x", body: "no" },
    ]);
    const files = untar(bytes, "templates/nextjs");
    expect(files.map((f) => f.path)).toEqual(["package.json", "bin/run.sh"]);
    expect(decode(files[0]!.data)).toBe("{}");
    expect(files[1]!.executable).toBe(true);
    expect(files[0]!.executable).toBe(false);
  });
  test("whole repo when no prefix", () => {
    expect(untar(tar([{ name: "r/a.txt", body: "a" }]), "").map((f) => f.path)).toEqual(["a.txt"]);
  });
  test("pax path overrides the header name", () => {
    const long = `r/${"d/".repeat(60)}file.txt`;
    const record = ` path=${long}\n`;
    let len = record.length + 1;
    while (`${len}${record}`.length !== len) len = `${len}${record}`.length;
    const bytes = tar([{ name: "PaxHeader", type: "x", body: `${len}${record}` }, { name: "r/short", body: "x" }]);
    expect(untar(bytes, "").map((f) => f.path)).toEqual([long.slice(2)]);
  });
  test("refuses traversal and links inside the template", () => {
    expect(() => untar(tar([{ name: "r/t/../../evil", body: "x" }]), "")).toThrow(/unsafe path/);
    expect(() => untar(tar([{ name: "r/t/link", type: "2" }]), "t")).toThrow(/link/);
  });
  test("links outside the wanted folder are ignored", () => {
    expect(untar(tar([{ name: "r/other/link", type: "2" }, { name: "r/t/a", body: "a" }]), "t").map((f) => f.path)).toEqual(["a"]);
  });
});

describe("local templates", () => {
  test("copies files, skipping node_modules, .next, and env files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mybase-tpl-"));
    try {
      await mkdir(join(dir, "app"), { recursive: true });
      await mkdir(join(dir, "node_modules/x"), { recursive: true });
      await mkdir(join(dir, ".next"), { recursive: true });
      await writeFile(join(dir, "app/page.tsx"), "page");
      await writeFile(join(dir, "node_modules/x/index.js"), "dep");
      await writeFile(join(dir, ".next/build"), "b");
      await writeFile(join(dir, ".env"), "SECRET=1");
      await writeFile(join(dir, ".env.local"), "SECRET=1");
      await writeFile(join(dir, ".env.example"), "SECRET=");
      const files = await fetchTemplate({ kind: "local", dir });
      expect(files.map((f) => f.path).sort()).toEqual([".env.example", "app/page.tsx"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("refuses symlinks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mybase-tpl-"));
    try {
      await symlink("/etc/passwd", join(dir, "passwd"));
      await expect(fetchTemplate({ kind: "local", dir })).rejects.toThrow(/link/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("manifest and filling", () => {
  test("validates services and links", () => {
    expect(parseManifest(null)).toEqual({});
    expect(() => parseManifest("{")).toThrow();
    expect(() => parseManifest(JSON.stringify({ services: ["nope"] }))).toThrow(/unknown service/);
    expect(() => parseManifest(JSON.stringify({ links: { email: "X" } }))).toThrow();
    expect(() => parseManifest(JSON.stringify({ links: { database: "bad key" } }))).toThrow();
    expect(parseManifest(JSON.stringify({ services: ["secrets"], links: { database: "DATABASE_URL", cache: true } })).links).toEqual({ database: "DATABASE_URL", cache: true });
  });
  test("replaces placeholders only in listed files and drops the manifest", () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    const files = [
      { path: "mybase.template.json", data: enc("{}"), executable: false },
      { path: "package.json", data: enc('{"name":"{{APP_NAME}}"}'), executable: false },
      { path: "mybase.config.ts", data: enc('project: "{{PROJECT}}"'), executable: false },
      { path: "docs.md", data: enc("{{PROJECT}}"), executable: false },
    ];
    const out = fillTemplate(files, { replace: ["package.json", "./mybase.config.ts"] }, { PROJECT: "shop", APP_NAME: "shop-web" });
    expect(out.map((f) => [f.path, decode(f.data)])).toEqual([
      ["package.json", '{"name":"shop-web"}'],
      ["mybase.config.ts", 'project: "shop"'],
      ["docs.md", "{{PROJECT}}"],
    ]);
  });
  test("app name from the directory", () => {
    expect(appNameFor("/x/My Cool_App")).toBe("my-cool-app");
    expect(appNameFor("/x/___")).toBe("app");
  });
});
