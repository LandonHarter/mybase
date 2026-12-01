// Provisions per-project databases on the shared Postgres server.
//
// Until the control-plane metadata store is decided (see CLAUDE.md), Postgres
// itself is the registry: a project is a database tagged with a mybase comment.
// That keeps projects across restarts without committing to a store.
import { SQL } from "bun";
import type { Logger } from "@mybase/shared/logger";
import { bucketName, databaseUrl, type DatabaseCredentials, type DatabaseInfo, type ServiceId } from "@mybase/shared";
import { ProjectExistsError } from "./errors";

const env = process.env;
const host = env.POSTGRES_HOST ?? "localhost";
const port = Number(env.POSTGRES_PORT ?? 5432);

/** Where the API itself reaches Postgres (the WebSocket proxy connects here too). */
export const pgAddress = { host, port };

// Unnamed statements only. Bun's SQL (1.3.x) mixes up its named prepared statements when a burst of
// queries shares a pool (the dashboard's ~30 parallel requests on load are enough): "bind message
// supplies 2 parameters, but prepared statement … requires 0", then "Failed to read data", and the
// pool wedges for good, so every later query (auth, email, cron, hosting) hangs until a restart.
// Without named statements the same burst runs clean. Every pool here must pass this.
const NO_PREPARE = { prepare: false } as const;

/** A superuser connection pool to one database on the shared server. */
export const connect = (database: string, max: number, idleTimeout?: number) =>
  new SQL({
    ...NO_PREPARE,
    hostname: host,
    port,
    username: env.POSTGRES_USER ?? "mybase",
    password: env.POSTGRES_PASSWORD ?? "change-me",
    database,
    max,
    idleTimeout,
  });

/** A pool on `database` as some other login role (project-db.ts: the unprivileged internal roles). */
export const connectAs = (database: string, username: string, password: string, max: number, idleTimeout?: number) =>
  new SQL({ ...NO_PREPARE, hostname: host, port, username, password, database, max, idleTimeout });

export const sql = connect("postgres", 4);

// Where apps reach Postgres, which differs from the API's view inside Docker.
const publicHost = env.MYBASE_DB_PUBLIC_HOST ?? "localhost";
const publicPort = Number(env.MYBASE_DB_PUBLIC_PORT ?? port);
// The WebSocket proxy (db-proxy.ts) is served by this API, so it follows the API's public URL.
export const wsUrl = env.MYBASE_DB_WS_URL || `${(env.MYBASE_PUBLIC_URL ?? "http://localhost:4000").replace(/^http/, "ws").replace(/\/$/, "")}/db`;

/** Every project role is a member, so pg_hba.conf can let only project roles in from the internet (db-public.ts). */
export const PROJECT_GROUP = "mybase_project";

// Set by db-public.ts once Postgres has a public certificate: connection strings then ask for TLS.
let publicTls = false;
export const setPublicTls = (on: boolean) => {
  publicTls = on;
};

// SQLSTATEs for duplicate_object (role) and duplicate_database.
const DUPLICATE = new Set(["42710", "42P04"]);
const isDuplicate = (err: unknown) => DUPLICATE.has((err as { errno?: string }).errno ?? "");

// Hex only, so it's safe inside a quoted SQL literal.
const newPassword = () => Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("hex");

/** Waits for Postgres to accept connections, so the API can start before it in Compose. */
export async function waitForPostgres(log: Logger, attempts = 30) {
  for (let attempt = 1; ; attempt++) {
    try {
      await sql`select 1`;
      log.info("postgres connected", { host, port });
      return;
    } catch (err) {
      if (attempt >= attempts) throw err;
      log.warn("postgres not ready, retrying", { host, port, attempt, err: (err as Error).message });
      await Bun.sleep(2000);
    }
  }
}

/** A registered project as Postgres knows it; projects.ts adds the storage details. */
export interface ProjectRecord {
  name: string;
  createdAt: string;
  displayName: string | null;
  description: string | null;
  database: DatabaseInfo;
  hasStorage: boolean;
  services: ServiceId[];
}

/** What a project database's comment holds (see listProjects). */
interface ProjectMeta {
  createdAt: string;
  displayName?: string;
  description?: string;
  storage?: { bucket: string };
  services?: ServiceId[];
}

// Single quotes doubled: the comment is a string literal, and identifiers can't be bound.
const commentSql = (name: string, meta: ProjectMeta) =>
  `comment on database "${name}" is '${JSON.stringify({ mybase: meta }).replaceAll("'", "''")}'`;

const credentialsFor = (name: string, password: string): DatabaseCredentials => {
  const db = { host: publicHost, port: publicPort, database: name, user: name, ssl: publicTls };
  return { ...db, password, url: databaseUrl(db, password) };
};

const databaseInfo = (name: string): DatabaseInfo => ({ host: publicHost, port: publicPort, name, user: name, ssl: publicTls, wsUrl });

export async function listProjects(): Promise<ProjectRecord[]> {
  const rows: { name: string; comment: string }[] = await sql`
    select d.datname as name, shobj_description(d.oid, 'pg_database') as comment
    from pg_database d
    where shobj_description(d.oid, 'pg_database') like '{"mybase":%'
    order by d.datname`;
  return rows.map(({ name, comment }) => {
    const meta: ProjectMeta = JSON.parse(comment).mybase;
    return {
      name,
      createdAt: meta.createdAt,
      displayName: meta.displayName ?? null,
      description: meta.description ?? null,
      database: databaseInfo(name), hasStorage: Boolean(meta.storage), services: meta.services ?? [],
    };
  });
}

/** Rewrites a project's registry entry. `name` must already match PROJECT_NAME_PATTERN. */
export async function updateProjectMeta(name: string, update: (meta: ProjectMeta) => ProjectMeta) {
  const [row]: { comment: string | null }[] = await sql`
    select shobj_description(oid, 'pg_database') as comment from pg_database where datname = ${name}`;
  if (!row?.comment?.startsWith('{"mybase":')) return false;
  await sql.unsafe(commentSql(name, update(JSON.parse(row.comment).mybase)));
  return true;
}

/** Whether a mybase project database with this name exists. */
export async function projectExists(name: string): Promise<boolean> {
  const rows = await sql`
    select 1 from pg_database
    where datname = ${name} and shobj_description(oid, 'pg_database') like '{"mybase":%'`;
  return rows.length > 0;
}

/**
 * Creates a login role and a database it owns, both named after the project.
 * The database comment registers it as a project (see listProjects).
 * `name` must already match PROJECT_NAME_PATTERN: identifiers can't be bound as
 * parameters, so the pattern is what makes the interpolation below safe.
 */
export async function createDatabase(name: string, log: Logger): Promise<{ project: ProjectRecord; credentials: DatabaseCredentials }> {
  const password = newPassword();
  const createdAt = new Date().toISOString();
  const ident = `"${name}"`;
  // Registers the bucket too. It's created right after; if that fails the caller drops this database.
  const storage = { bucket: bucketName(name) };

  try {
    await sql.unsafe(`create role ${ident} login password '${password}'`);
  } catch (err) {
    if (isDuplicate(err)) throw new ProjectExistsError(`project "${name}" already exists`);
    throw err;
  }

  // CREATE DATABASE can't run inside a transaction, so undo by hand on failure.
  // Only drop what this call created: a duplicate name means the database belongs to someone else.
  let createdDatabase = false;
  try {
    await sql.unsafe(`create database ${ident} owner ${ident}`);
    createdDatabase = true;
    await sql.unsafe(`revoke all on database ${ident} from public`);
    await sql.unsafe(`grant ${PROJECT_GROUP} to ${ident}`);
    await sql.unsafe(commentSql(name, { createdAt, storage, services: [] }));
  } catch (err) {
    if (createdDatabase) {
      await sql.unsafe(`drop database ${ident}`).catch((dropErr) => log.error("database cleanup failed", { database: name, err: dropErr }));
    }
    await sql.unsafe(`drop role ${ident}`).catch((dropErr) => log.error("role cleanup failed", { role: name, err: dropErr }));
    if (isDuplicate(err)) throw new ProjectExistsError(`project "${name}" already exists`);
    throw err;
  }

  return {
    project: { name, createdAt, displayName: null, description: null, database: databaseInfo(name), hasStorage: true, services: [] },
    credentials: credentialsFor(name, password),
  };
}

/**
 * Gives the project's role a new password and returns its credentials. Open connections keep
 * working; new ones need the new password. `name` must already match PROJECT_NAME_PATTERN.
 */
export async function rotateDatabasePassword(name: string, log: Logger): Promise<DatabaseCredentials> {
  const password = newPassword();
  await sql.unsafe(`alter role "${name}" password '${password}'`);
  log.info("database password rotated", { database: name });
  return credentialsFor(name, password);
}

/**
 * Drops the project's database and role, disconnecting anyone still using it.
 * Each step tolerates the object already being gone, so a partial delete can be retried.
 * `name` must already match PROJECT_NAME_PATTERN (see createDatabase).
 */
export async function dropDatabase(name: string, log: Logger) {
  const ident = `"${name}"`;
  // FORCE terminates open connections (Postgres 13+).
  await sql.unsafe(`drop database if exists ${ident} with (force)`);
  // The internal role the dashboard's tools log in as (project-db.ts).
  await sql.unsafe(`drop role if exists "mybase-as-${name}"`);
  await sql.unsafe(`drop role if exists ${ident}`);
  log.info("database dropped", { database: name });
}
