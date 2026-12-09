CREATE TABLE `vibes` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`phrase` text NOT NULL,
	`embedding` text NOT NULL,
	`likes` text DEFAULT '[]' NOT NULL,
	`dislikes` text DEFAULT '[]' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
