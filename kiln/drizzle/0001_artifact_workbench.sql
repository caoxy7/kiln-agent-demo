CREATE TABLE `acceptance_plans` (
	`artifact_id` text PRIMARY KEY NOT NULL,
	`plan` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `acceptance_reports` (
	`file_id` text PRIMARY KEY NOT NULL,
	`plan` text NOT NULL,
	`observations` text NOT NULL,
	`checked_at` integer NOT NULL,
	FOREIGN KEY (`file_id`) REFERENCES `files`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `workflows` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`source_run_id` text NOT NULL,
	`name` text NOT NULL,
	`spec` text NOT NULL,
	`created` integer NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`source_run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `workflows_source` ON `workflows` (`session_id`,`source_run_id`);