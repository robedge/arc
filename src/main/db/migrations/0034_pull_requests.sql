CREATE TABLE `pr_checks` (
	`id` text PRIMARY KEY NOT NULL,
	`pull_request_id` text NOT NULL,
	`name` text NOT NULL,
	`external_id` text,
	`state` text NOT NULL,
	`started_at` integer,
	`completed_at` integer,
	`has_log` integer DEFAULT false NOT NULL,
	`log_ref` text,
	`rerun_ref` text,
	`details_url` text,
	FOREIGN KEY (`pull_request_id`) REFERENCES `session_pull_requests`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "pr_checks_state_check" CHECK("pr_checks"."state" IN ('waiting','running','passed','failed','cancelled','skipped'))
);
--> statement-breakpoint
CREATE INDEX `pr_checks_pr_state_idx` ON `pr_checks` (`pull_request_id`,`state`);--> statement-breakpoint
CREATE UNIQUE INDEX `pr_checks_pr_name_unq` ON `pr_checks` (`pull_request_id`,`name`);--> statement-breakpoint
CREATE TABLE `pr_comments` (
	`id` text PRIMARY KEY NOT NULL,
	`pull_request_id` text NOT NULL,
	`external_id` text NOT NULL,
	`author` text NOT NULL,
	`is_own` integer DEFAULT false NOT NULL,
	`body` text NOT NULL,
	`body_hash` text NOT NULL,
	`path` text,
	`line` integer,
	`side` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`status` text DEFAULT 'new' NOT NULL,
	`message_id` integer,
	`sent_body_hash` text,
	FOREIGN KEY (`pull_request_id`) REFERENCES `session_pull_requests`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "pr_comments_side_check" CHECK("pr_comments"."side" IS NULL OR "pr_comments"."side" IN ('old','new')),
	CONSTRAINT "pr_comments_status_check" CHECK("pr_comments"."status" IN ('new','seen','sent'))
);
--> statement-breakpoint
CREATE INDEX `pr_comments_line_idx` ON `pr_comments` (`pull_request_id`,`path`) WHERE "pr_comments"."path" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `pr_comments_new_idx` ON `pr_comments` (`pull_request_id`) WHERE "pr_comments"."status" = 'new';--> statement-breakpoint
CREATE UNIQUE INDEX `pr_comments_pr_external_unq` ON `pr_comments` (`pull_request_id`,`external_id`);--> statement-breakpoint
CREATE TABLE `session_pull_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`session_project_id` integer NOT NULL,
	`host` text NOT NULL,
	`repo_ref` text NOT NULL,
	`number` integer NOT NULL,
	`url` text NOT NULL,
	`title` text NOT NULL,
	`state` text NOT NULL,
	`target_branch` text NOT NULL,
	`head_sha` text,
	`opened_by` text NOT NULL,
	`refreshed_at` integer,
	`finished_notified_sha` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`session_project_id`) REFERENCES `session_projects`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "session_pull_requests_host_check" CHECK("session_pull_requests"."host" IN ('github','gitlab')),
	CONSTRAINT "session_pull_requests_state_check" CHECK("session_pull_requests"."state" IN ('open','draft','merged','closed')),
	CONSTRAINT "session_pull_requests_opened_by_check" CHECK("session_pull_requests"."opened_by" IN ('arc','found'))
);
--> statement-breakpoint
CREATE INDEX `session_pull_requests_live_idx` ON `session_pull_requests` (`session_project_id`) WHERE "session_pull_requests"."state" IN ('open','draft');--> statement-breakpoint
CREATE UNIQUE INDEX `session_pull_requests_project_number_unq` ON `session_pull_requests` (`session_project_id`,`number`);