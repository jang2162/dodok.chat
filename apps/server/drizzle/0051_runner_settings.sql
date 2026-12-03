CREATE TABLE `runner_settings` (
	`runner_token_id` text PRIMARY KEY NOT NULL,
	`version` integer NOT NULL,
	`settings_json` text NOT NULL,
	`updated_at` integer NOT NULL,
	`updated_by` text,
	`seen_ceiling_root_ids_json` text DEFAULT '[]' NOT NULL,
	`ceiling_json` text,
	FOREIGN KEY (`runner_token_id`) REFERENCES `runner_tokens`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`updated_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
