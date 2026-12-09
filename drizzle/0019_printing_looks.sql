ALTER TABLE `cards` ADD `looks` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `printings` ADD `looks` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `printings` ADD `illustration_id` text;--> statement-breakpoint
CREATE INDEX `printings_illustration_idx` ON `printings` (`illustration_id`);