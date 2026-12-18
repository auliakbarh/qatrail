import { describe, expect, it } from "vitest";
import { BACKUP_PREFIX as P, backupKey, intKnob, keysToPrune, looksLikePgDump, normalizePrefix, parseDatabaseUrl, pgCommand, pgListCommand, resolveBackupKey, sortBackups } from "./dbBackupLogic.js";

const day = (n: number) => new Date(Date.UTC(2026, 11, 20) - n * 86_400_000);
const obj = (n: number) => ({ key: `${P}qatrail-d${n}.dump`, lastModified: day(n) });
const target = parseDatabaseUrl("postgresql://qar:p%40ss@db.internal:6543/qa_reporting?schema=public");

describe("dbBackupLogic", () => {
  it("parses DATABASE_URL (decoding, defaults, no query)", () => {
    expect(target).toEqual({ host: "db.internal", port: "6543", user: "qar", password: "p@ss", database: "qa_reporting" });
    expect(parseDatabaseUrl("postgres://u:p@h/d").port).toBe("5432");
    expect(() => parseDatabaseUrl("mysql://u:p@h/d")).toThrow();
    expect(() => parseDatabaseUrl("postgresql://u:p@h/")).toThrow();
  });
  it("names backups chronologically under a prefix that is neither JCB's nor the public one", () => {
    expect(backupKey(new Date("2026-12-18T10:30:00.123Z"))).toBe("qatrail-db-backups/qatrail-2026-12-18T10-30-00Z.dump");
    expect(P.startsWith("db-backups/")).toBe(false);
    expect(P.startsWith("qatrail/")).toBe(false);
  });
  it("normalizes BACKUP_PREFIX and refuses shared prefixes", () => {
    expect(normalizePrefix(undefined)).toBe(P);
    expect(normalizePrefix("  ")).toBe(P);
    expect(normalizePrefix("/dumps/qa")).toBe("dumps/qa/");
    expect(() => normalizePrefix("db-backups/")).toThrow(/shared prefix/);
    expect(() => normalizePrefix("db-backups/qatrail")).toThrow();
    expect(() => normalizePrefix("qatrail/backups")).toThrow();
  });
  it("only ever sees its own dumps — JCB's objects and strays are invisible", () => {
    const foreign = [
      { key: "db-backups/jcb-d1.dump", lastModified: day(99) },
      { key: `${P}readme.txt`, lastModified: day(99) },
      { key: `${P}nested/qatrail-x.dump`, lastModified: day(99) },
    ];
    expect(sortBackups([...foreign, obj(1)]).map((o) => o.key)).toEqual([obj(1).key]);
    expect(keysToPrune([...foreign, ...[20, 30, 40, 50].map(obj)], day(0), 14, 3)).toEqual([obj(50).key]);
  });
  it("prunes by age but always keeps the newest N", () => {
    const objs = [0, 1, 2, 3, 20, 30, 40].map(obj);
    expect(keysToPrune(objs, day(0), 14, 3)).toEqual([obj(20).key, obj(30).key, obj(40).key]);
    expect(keysToPrune([0, 1].map(obj), day(0), 14, 0)).toEqual([]);
  });
  it("resolves latest / bare names, refuses unknown", () => {
    const objs = [obj(5), obj(1), obj(9)];
    expect(resolveBackupKey("latest", objs)).toBe(obj(1).key);
    expect(resolveBackupKey("qatrail-d9.dump", objs)).toBe(obj(9).key);
    expect(() => resolveBackupKey("nope.dump", objs)).toThrow(/not found/);
    expect(() => resolveBackupKey("../db-backups/jcb-d1.dump", objs)).toThrow(/not found/);
    expect(() => resolveBackupKey("latest", [])).toThrow(/No backups/);
  });
  it("builds host (password in env, not argv) and docker commands", () => {
    const h = pgCommand("host", "pg_dump", target, "c", ["-Fc"]);
    expect(h.env.PGPASSWORD).toBe("p@ss");
    expect(h.args.join(" ")).not.toContain("p@ss");
    expect(h.args).toEqual(["-h", "db.internal", "-p", "6543", "-U", "qar", "-d", "qa_reporting", "-Fc"]);
    const d = pgCommand("docker", "pg_restore", target, "qar_postgres", ["--clean"]);
    expect(d).toEqual({ cmd: "docker", args: ["exec", "-i", "qar_postgres", "pg_restore", "-U", "qar", "-d", "qa_reporting", "--clean"], env: {} });
    expect(pgListCommand("docker", "x").args).toEqual(["exec", "-i", "x", "pg_restore", "-l"]);
  });
  it("detects a custom-format dump", () => {
    expect(looksLikePgDump(Buffer.from("PGDMP\u0001rest"))).toBe(true);
    expect(looksLikePgDump(Buffer.from("-- plain sql"))).toBe(false);
  });
  it("int knobs fall back on garbage", () => {
    expect(intKnob("7", 14)).toBe(7);
    expect(intKnob("0", 3)).toBe(0);
    expect(intKnob(undefined, 14)).toBe(14);
    expect(intKnob("abc", 3)).toBe(3);
    expect(intKnob("-1", 3)).toBe(3);
    expect(intKnob("", 3)).toBe(3);
  });
});
