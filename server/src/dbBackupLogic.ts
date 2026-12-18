// Pure helpers for the S3 database backup CLI (dbBackup.ts): key naming, retention, pg tool invocation.

/** Deliberately NOT under JCB's `db-backups/` (its prune/`latest` take everything below that) nor `qatrail/` (public-read attachments). */
export const BACKUP_PREFIX = "qatrail-db-backups/";
const FORBIDDEN_PREFIXES = ["db-backups/", "qatrail/"];

/** BACKUP_PREFIX env → a safe prefix: trailing slash, never inside a prefix another job prunes or the public one. */
export function normalizePrefix(raw?: string): string {
  let p = (raw ?? "").trim().replace(/^\/+/, "");
  if (!p) return BACKUP_PREFIX;
  if (!p.endsWith("/")) p += "/";
  if (FORBIDDEN_PREFIXES.some((f) => p.startsWith(f))) throw new Error(`BACKUP_PREFIX "${p}" is inside a shared prefix (${FORBIDDEN_PREFIXES.join(", ")})`);
  return p;
}

export interface PgTarget {
  host: string;
  port: string;
  user: string;
  password: string;
  database: string;
}

/** postgresql://user:pass@host:5432/db?schema=public → parts (query string dropped). */
export function parseDatabaseUrl(url: string): PgTarget {
  const u = new URL(url);
  if (!/^postgres(ql)?:$/.test(u.protocol)) throw new Error("DATABASE_URL must be a postgresql:// URL");
  const database = decodeURIComponent(u.pathname.replace(/^\//, ""));
  if (!database) throw new Error("DATABASE_URL has no database name");
  return {
    host: u.hostname || "localhost",
    port: u.port || "5432",
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database,
  };
}

/** qatrail-db-backups/qatrail-2026-12-18T10-30-00Z.dump — sorts chronologically as plain text. */
export function backupKey(now: Date, prefix = BACKUP_PREFIX): string {
  return `${prefix}qatrail-${now.toISOString().slice(0, 19).replace(/:/g, "-")}Z.dump`;
}

export interface BackupObject {
  key: string;
  lastModified: Date;
}

/** Newest first; only our own `<prefix>qatrail-*.dump` files — anything else under the prefix is never listed, restored or pruned. */
export function sortBackups<T extends BackupObject>(objs: T[], prefix = BACKUP_PREFIX): T[] {
  return objs
    .filter((o) => o.key.startsWith(prefix + "qatrail-") && o.key.endsWith(".dump") && !o.key.slice(prefix.length).includes("/"))
    .sort((a, b) => b.lastModified.getTime() - a.lastModified.getTime());
}

/** Keys to delete: older than keepDays, but the newest keepMin are never pruned (a dead cron must not empty the bucket). */
export function keysToPrune(objs: BackupObject[], now: Date, keepDays: number, keepMin: number, prefix = BACKUP_PREFIX): string[] {
  const cutoff = now.getTime() - keepDays * 86_400_000;
  return sortBackups(objs, prefix)
    .slice(Math.max(0, keepMin))
    .filter((o) => o.lastModified.getTime() < cutoff)
    .map((o) => o.key);
}

/** "latest", or an exact key (the bare file name is accepted too). */
export function resolveBackupKey(arg: string, objs: BackupObject[], prefix = BACKUP_PREFIX): string {
  const all = sortBackups(objs, prefix);
  if (arg === "latest") {
    if (!all.length) throw new Error("No backups found in the bucket");
    return all[0].key;
  }
  const key = arg.startsWith(prefix) ? arg : prefix + arg;
  if (!all.some((o) => o.key === key)) throw new Error(`Backup not found: ${key}`);
  return key;
}

export type PgMode = "host" | "docker";

export interface PgCommand {
  cmd: string;
  args: string[];
  env: Record<string, string>;
}

/**
 * Command for a pg tool. host = tool on PATH, connects over TCP with PGPASSWORD (never on the argv).
 * docker = `docker exec -i <container>`, local socket inside the container (no password), which also
 * sidesteps client/server version mismatches.
 */
export function pgCommand(mode: PgMode, tool: "pg_dump" | "pg_restore", t: PgTarget, container: string, extra: string[]): PgCommand {
  if (mode === "docker") {
    return { cmd: "docker", args: ["exec", "-i", container, tool, "-U", t.user, "-d", t.database, ...extra], env: {} };
  }
  return {
    cmd: tool,
    args: ["-h", t.host, "-p", t.port, "-U", t.user, "-d", t.database, ...extra],
    env: { PGPASSWORD: t.password },
  };
}

/** `pg_restore -l` has no database argument; this is the version that only reads the archive from stdin. */
export function pgListCommand(mode: PgMode, container: string): PgCommand {
  return mode === "docker"
    ? { cmd: "docker", args: ["exec", "-i", container, "pg_restore", "-l"], env: {} }
    : { cmd: "pg_restore", args: ["-l"], env: {} };
}

/** A custom-format dump starts with "PGDMP". */
export const looksLikePgDump = (buf: Buffer): boolean => buf.length > 5 && buf.subarray(0, 5).toString("latin1") === "PGDMP";

/** Integer env knob; a typo falls back to the default instead of becoming NaN (NaN keepMin would prune everything). */
export function intKnob(raw: string | undefined, def: number): number {
  const n = Number(raw);
  return raw?.trim() && Number.isInteger(n) && n >= 0 ? n : def;
}
