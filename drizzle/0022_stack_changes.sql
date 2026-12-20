CREATE TABLE `request_keys` (
	`key` text PRIMARY KEY NOT NULL,
	`at` text NOT NULL,
	`status` integer,
	`answer` text
);
--> statement-breakpoint
CREATE INDEX `request_keys_at_idx` ON `request_keys` (`at`);--> statement-breakpoint
ALTER TABLE `collection_items` ADD `updated_at` text;--> statement-breakpoint
ALTER TABLE `import_batches` ADD `changes` text;