import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// Unrelated fixtures retain ordinary Foundations semantics with no grants.
// Execute the exact shipped predicate so runtime queries also exercise grants.
export async function installCircleRevealFunction(db) {
  await db.exec(`
    create table if not exists public.circles(id uuid primary key, status text, activated_at timestamptz, ends_at timestamptz);
    create table if not exists public.circle_member_assignments(id bigint primary key, member_id uuid, circle_id uuid, assigned_at timestamptz, ended_at timestamptz);
    create table if not exists public.member_circle_reveal_grants(
      id uuid primary key default gen_random_uuid(), circle_member_assignment_id bigint,
      member_id uuid, circle_id uuid, granted_at timestamptz default now(), revoked_at timestamptz
    );
  `);
  const migration = await readFile(new URL("../../db/migrations/20261202211000_circle_affiliations_and_retention.sql", import.meta.url), "utf8");
  await db.exec("alter table public.circle_member_assignments add column if not exists assignment_kind text default 'primary'");
  // Some read-only harnesses omit the identity tables used exclusively by the
  // secondary-seat branch. Compile those table references at first execution.
  await db.exec("set check_function_bodies=off");
  for (const declaration of [
    "create function private.ruined_circle_affiliation_eligible(",
    "create function private.ruined_circle_seat_is_revealed(",
    "create or replace function private.ruined_member_circle_is_revealed(",
  ]) {
    const start = migration.indexOf(declaration);
    const end = migration.indexOf("$$;", start);
    assert.ok(start >= 0 && end > start, "Missing shipped Circle reveal predicate");
    await db.exec(migration.slice(start, end + 3).replace(/^create function/, "create or replace function"));
  }
  await db.exec("set check_function_bodies=on");
}
