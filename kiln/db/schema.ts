// Intentionally empty by default.
// Add Drizzle tables here when the site actually needs a database.
// See examples/d1/db/schema.ts for an opt-in example.
import { sql } from "drizzle-orm";
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const sessions = sqliteTable("sessions", {
  id: text().primaryKey(),
  expires: integer().notNull(),
});

export const threads = sqliteTable("threads", {
  id: text().primaryKey(),
  session_id: text().notNull().references(() => sessions.id),
  title: text().notNull(),
  created: integer().notNull(),
}, table => [index("threads_session").on(table.session_id, table.created)]);

export const runs = sqliteTable("runs", {
  id: text().primaryKey(),
  thread_id: text().notNull().references(() => threads.id),
  request_id: text().notNull(),
  request_body: text().notNull(),
  prompt: text().notNull(),
  attachments: text().notNull(),
  retry_of: text(),
  status: text().notNull(),
  step: integer().notNull().default(0),
  tool_count: integer().notNull().default(0),
  attempts: integer().notNull().default(0),
  lease_token: text(),
  lease_until: integer(),
  transcript: text().notNull().default("[]"),
  reply: text(),
  error: text(),
  created: integer().notNull(),
}, table => [
  uniqueIndex("runs_request").on(table.thread_id, table.request_id),
  uniqueIndex("runs_active").on(table.thread_id).where(sql`${table.status} in ('pending', 'running')`),
  index("runs_thread_time").on(table.thread_id, table.created),
  index("runs_time").on(table.created),
]);

export const files = sqliteTable("files", {
  id: text().primaryKey(),
  thread_id: text().notNull().references(() => threads.id),
  run_id: text().references(() => runs.id),
  artifact_id: text(),
  parent_id: text(),
  version: integer().notNull().default(0),
  kind: text().notNull(),
  name: text().notNull(),
  content: text().notNull(),
  state: text().notNull(),
  created: integer().notNull(),
}, table => [
  index("files_thread_artifact").on(table.thread_id, table.artifact_id, table.version),
  index("files_run").on(table.run_id, table.state),
  uniqueIndex("files_published_version").on(table.artifact_id, table.version).where(sql`${table.state} = 'published'`),
]);

export const events = sqliteTable("events", {
  run_id: text().notNull().references(() => runs.id),
  seq: integer().notNull(),
  kind: text().notNull(),
  message: text().notNull(),
}, table => [primaryKey({ columns: [table.run_id, table.seq] })]);

export const acceptancePlans = sqliteTable("acceptance_plans", {
  artifact_id: text().primaryKey(),
  plan: text().notNull(),
});

export const acceptanceReports = sqliteTable("acceptance_reports", {
  file_id: text().primaryKey().references(() => files.id),
  plan: text().notNull(),
  observations: text().notNull(),
  checked_at: integer().notNull(),
});

export const workflows = sqliteTable("workflows", {
  id: text().primaryKey(),
  session_id: text().notNull().references(() => sessions.id),
  source_run_id: text().notNull().references(() => runs.id),
  name: text().notNull(),
  spec: text().notNull(),
  created: integer().notNull(),
}, table => [uniqueIndex("workflows_source").on(table.session_id, table.source_run_id)]);
