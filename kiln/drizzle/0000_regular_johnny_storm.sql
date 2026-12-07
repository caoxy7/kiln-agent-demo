CREATE TABLE `events` (
	`run_id` text NOT NULL,
	`seq` integer NOT NULL,
	`kind` text NOT NULL,
	`message` text NOT NULL,
	PRIMARY KEY(`run_id`, `seq`),
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `files` (
	`id` text PRIMARY KEY NOT NULL,
	`thread_id` text NOT NULL,
	`run_id` text,
	`artifact_id` text,
	`parent_id` text,
	`version` integer DEFAULT 0 NOT NULL,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`content` text NOT NULL,
	`state` text NOT NULL,
	`created` integer NOT NULL,
	FOREIGN KEY (`thread_id`) REFERENCES `threads`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `files_thread_artifact` ON `files` (`thread_id`,`artifact_id`,`version`);--> statement-breakpoint
CREATE INDEX `files_run` ON `files` (`run_id`,`state`);--> statement-breakpoint
CREATE UNIQUE INDEX `files_published_version` ON `files` (`artifact_id`,`version`) WHERE "files"."state" = 'published';--> statement-breakpoint
CREATE TABLE `runs` (
	`id` text PRIMARY KEY NOT NULL,
	`thread_id` text NOT NULL,
	`request_id` text NOT NULL,
	`request_body` text NOT NULL,
	`prompt` text NOT NULL,
	`attachments` text NOT NULL,
	`retry_of` text,
	`status` text NOT NULL,
	`step` integer DEFAULT 0 NOT NULL,
	`tool_count` integer DEFAULT 0 NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`lease_token` text,
	`lease_until` integer,
	`transcript` text DEFAULT '[]' NOT NULL,
	`reply` text,
	`error` text,
	`created` integer NOT NULL,
	FOREIGN KEY (`thread_id`) REFERENCES `threads`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `runs_request` ON `runs` (`thread_id`,`request_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `runs_active` ON `runs` (`thread_id`) WHERE "runs"."status" in ('pending', 'running');--> statement-breakpoint
CREATE INDEX `runs_thread_time` ON `runs` (`thread_id`,`created`);--> statement-breakpoint
CREATE INDEX `runs_time` ON `runs` (`created`);--> statement-breakpoint
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`expires` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `threads` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`title` text NOT NULL,
	`created` integer NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `threads_session` ON `threads` (`session_id`,`created`);