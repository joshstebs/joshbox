import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core';
export const characters = sqliteTable('characters', {
  id: text('id').primaryKey(), userId: text('user_id').notNull(),
  name: text('name').notNull(), description: text('description').notNull(), createdAt: integer('created_at').notNull(),
}, table => [index('characters_user').on(table.userId)]);
export const jobs = sqliteTable('jobs', {
  id: text('id').primaryKey(), userId: text('user_id').notNull(), kind: text('kind').notNull(),
  prompt: text('prompt').notNull(), negative: text('negative').notNull(), mode: text('mode').notNull(),
  aspect: text('aspect').notNull(), seed: integer('seed').notNull(), duration: integer('duration'), parentJobId: text('parent_job_id'), status: text('status').notNull(), remoteId: text('remote_id'),
  message: text('message'), media: text('media').notNull().default('[]'), createdAt: integer('created_at').notNull(), updatedAt: integer('updated_at').notNull(),
}, table => [index('jobs_user').on(table.userId)]);
