CREATE TABLE `delegation_members` (
	`delegation_id` text NOT NULL,
	`position` integer NOT NULL,
	`agent_id` text NOT NULL,
	`run_id` text,
	`blocked_reason` text,
	PRIMARY KEY(`delegation_id`, `position`),
	FOREIGN KEY (`delegation_id`) REFERENCES `delegations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `delegation_members_run` ON `delegation_members` (`run_id`);--> statement-breakpoint
CREATE TABLE `delegations` (
	`id` text PRIMARY KEY NOT NULL,
	`channel_id` text NOT NULL,
	`conversation_id` text NOT NULL,
	`thread_root_id` text,
	`delegator_agent_id` text NOT NULL,
	`delegator_run_id` text NOT NULL,
	`status` text NOT NULL,
	`deadline_at` integer NOT NULL,
	`timed_out` integer DEFAULT false NOT NULL,
	`wake_run_id` text,
	`result_text` text,
	`created_at` integer NOT NULL,
	`closed_at` integer,
	FOREIGN KEY (`channel_id`) REFERENCES `channels`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`delegator_agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `delegations_conversation_status` ON `delegations` (`conversation_id`,`status`);--> statement-breakpoint
CREATE INDEX `delegations_delegator_run` ON `delegations` (`delegator_run_id`);--> statement-breakpoint
CREATE INDEX `delegations_wake_run` ON `delegations` (`wake_run_id`);