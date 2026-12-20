CREATE TABLE `oracle_tags` (
	`slug` text PRIMARY KEY NOT NULL,
	`label` text NOT NULL,
	`cards` text DEFAULT '[]' NOT NULL,
	`size` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE `cards` ADD `otags` text;--> statement-breakpoint
ALTER TABLE `cards` ADD `tagger_roles` text;--> statement-breakpoint
ALTER TABLE `edhrec_cache` ADD `summary` text;