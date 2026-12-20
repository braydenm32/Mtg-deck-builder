-- Stacks from before `updated_at` existed: count them as last changed when they were added.
UPDATE `collection_items` SET `updated_at` = `added_at` WHERE `updated_at` IS NULL;
