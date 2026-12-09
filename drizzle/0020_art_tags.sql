CREATE TABLE `art_tags` (
	`slug` text PRIMARY KEY NOT NULL,
	`label` text NOT NULL,
	`illustrations` text DEFAULT '' NOT NULL,
	`children` text DEFAULT '[]' NOT NULL,
	`aliases` text DEFAULT '[]' NOT NULL,
	`updated_at` text NOT NULL
);
