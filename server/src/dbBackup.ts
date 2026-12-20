// Database backup / restore to a PRIVATE S3 bucket (works for nginx+pm2 hosts and Docker Postgres).
//   npm run db:backup                 dump → verify → upload <prefix>qatrail-<UTC>.dump → prove it is not public → prune
//   npm run db:backups                list the bucket's backups
//   npm run db:restore -- <key|latest> --yes   download + pg_restore --clean into DATABASE_URL's DB
// Env: DATABASE_URL, BACKUP_BUCKET_NAME (required; refuses the public attachment bucket), BACKUP_AWS_* (fall back to AWS_*;
//      the IAM user needs s3:ListBucket too), BACKUP_PREFIX (default qatrail-db-backups/),
//      BACKUP_PG_MODE=auto|host|docker (auto: docker when QAR_DB_CONTAINER is running, else pg tools on PATH),
//      QAR_DB_CONTAINER=qar_postgres, BACKUP_KEEP_DAYS=14, BACKUP_KEEP_MIN=3.
// ponytail: the dump is held in memory (fine for this DB's size; S3 PutObject caps at 5 GB).
import { spawn } from "node:child_process";
import { env } from "./env.js";
import { backupObjectUrl, hasBackupConfig, s3Delete, s3Get, s3List, s3Put } from "./s3.js";
import {
  backupKey,
  intKnob,
  keysToPrune,
  looksLikePgDump,
  normalizePrefix,
  parseDatabaseUrl,
  pgCommand,
  pgListCommand,
  resolveBackupKey,
  sortBackups,
  type PgCommand,
  type PgMode,
} from "./dbBackupLogic.js";

const container = process.env.QAR_DB_CONTAINER || "qar_postgres";
const mb = (n: number) => `${(n / 1_048_576).toFixed(1)} MB`;

function run(c: PgCommand, input?: Buffer): Promise<{ code: number; out: Buffer; err: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn(c.cmd, c.args, { env: { ...process.env, ...c.env } });
    const out: Buffer[] = [];
    let err = "";
    p.stdout.on("data", (d) => out.push(d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", (e) => reject(new Error(`${c.cmd}: ${e.message}`)));
    p.on("close", (code) => resolve({ code: code ?? 1, out: Buffer.concat(out), err: err.trim() }));
    p.stdin.on("error", () => {}); // the tool may exit before reading everything; its exit code tells
    p.stdin.end(input);
  });
}

async function pickMode(): Promise<PgMode> {
  const forced = process.env.BACKUP_PG_MODE;
  if (forced === "host" || forced === "docker") return forced;
  const r = await run({ cmd: "docker", args: ["inspect", "-f", "{{.State.Running}}", container], env: {} }).catch(() => null);
  return r?.code === 0 && r.out.toString().trim() === "true" ? "docker" : "host";
}

function target() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  return parseDatabaseUrl(url);
}

function setup() {
  if (!hasBackupConfig()) throw new Error("Backup S3 is not configured (BACKUP_BUCKET_NAME + AWS_REGION / keys)");
  // The attachment bucket is public-read: a dump there would be world-readable. Opt-in only, for a bucket whose policy you checked.
  if (env.backup.bucket === env.s3.bucket && process.env.BACKUP_ALLOW_SHARED_BUCKET !== "1")
    throw new Error(`BACKUP_BUCKET_NAME is the attachment bucket (${env.s3.bucket}), which is public-read. Use a private bucket (or BACKUP_ALLOW_SHARED_BUCKET=1 after checking its policy).`);
  return normalizePrefix(env.backup.prefix);
}

async function backup() {
  const prefix = setup();
  const t = target();
  const mode = await pickMode();
  const dump = await run(pgCommand(mode, "pg_dump", t, container, ["-Fc", "--no-owner", "--no-acl"]));
  if (dump.code !== 0) throw new Error(`pg_dump failed (${mode}): ${dump.err}`);
  if (!looksLikePgDump(dump.out)) throw new Error("pg_dump produced no valid archive");
  // Refuse to upload an archive pg_restore itself can't read.
  const check = await run(pgListCommand(mode, container), dump.out);
  if (check.code !== 0) throw new Error(`dump failed verification: ${check.err}`);

  const key = backupKey(new Date(), prefix);
  await s3Put(key, dump.out, "application/octet-stream");
  console.log(`✔ ${t.database} (${mode}) → s3://${env.backup.bucket}/${key}  ${mb(dump.out.length)}  ${check.out.toString().split("\n").filter((l) => l && !l.startsWith(";")).length} objects`);

  // A public bucket policy would expose this file; an anonymous HEAD must be refused. Anything readable is deleted on the spot.
  const anon = await fetch(backupObjectUrl(key), { method: "HEAD" }).catch(() => null);
  if (anon?.ok) {
    await s3Delete(key);
    throw new Error(`${key} was readable WITHOUT credentials — deleted. Close the bucket policy / Block Public Access for this prefix, then retry.`);
  }
  if (!anon) console.log("  ⚠ could not run the anonymous-access check (no network to S3?) — verify the bucket is private");

  const keepDays = intKnob(process.env.BACKUP_KEEP_DAYS, 14);
  const keepMin = intKnob(process.env.BACKUP_KEEP_MIN, 3);
  const old = keysToPrune(await s3List(prefix), new Date(), keepDays, keepMin, prefix);
  for (const k of old) await s3Delete(k);
  if (old.length) console.log(`  pruned ${old.length} backup(s) older than ${keepDays} days`);
}

async function list() {
  const prefix = setup();
  for (const o of sortBackups(await s3List(prefix), prefix)) console.log(`${o.lastModified.toISOString()}  ${mb(o.size).padStart(9)}  ${o.key}`);
}

async function restore(arg: string | undefined, yes: boolean) {
  const prefix = setup();
  if (!arg) throw new Error("Usage: db:restore -- <key|latest> --yes");
  const t = target();
  const key = resolveBackupKey(arg, await s3List(prefix), prefix);
  const mode = await pickMode();
  console.log(`Restore ${key} → database "${t.database}" on ${mode === "docker" ? `container ${container}` : `${t.host}:${t.port}`}\n  (existing objects are DROPPED and replaced — stop qar-server first)`);
  if (!yes) throw new Error("Add --yes to proceed");
  const dump = await s3Get(key);
  if (!looksLikePgDump(dump)) throw new Error("Downloaded file is not a pg_dump archive");
  const res = await run(pgCommand(mode, "pg_restore", t, container, ["--no-owner", "--no-acl", "--clean", "--if-exists"]), dump);
  // pg_restore exits non-zero on harmless notices (e.g. a DROP of something absent); surface them, fail only on real errors.
  if (res.err) console.log(res.err.split("\n").slice(-10).join("\n"));
  if (res.code !== 0) console.log(`⚠ pg_restore exited ${res.code} — read the messages above before starting the app`);
  console.log("✔ done. Next: npm run db:push (must report the DB already in sync — do NOT accept data loss, do NOT db:seed), then start qar-server.");
}

const [cmd, ...rest] = process.argv.slice(2);
const job = cmd === "backup" ? backup() : cmd === "list" ? list() : cmd === "restore" ? restore(rest.find((a) => !a.startsWith("--")), rest.includes("--yes")) : Promise.reject(new Error("Usage: dbBackup.ts backup | list | restore <key|latest> --yes"));
job.catch((e) => {
  console.error(`✖ ${e.message}`);
  process.exit(1);
});
