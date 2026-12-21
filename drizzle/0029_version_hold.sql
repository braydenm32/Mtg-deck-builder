-- The card and printing triggers of 0025 wrote version:collection once for every row they fired on:
-- tens of thousands of extra row writes in a card download, on a plan that counts every row written.
-- Now a bulk write can hold them (bulkWrite in src/lib/versions.ts): it puts a version:hold row in
-- `meta` at the start of its batch, the triggers only mark that row (once) instead of moving the
-- version, and the batch moves the version once at its end if anything was marked, then removes the
-- hold. Batches are all-or-nothing, so a hold never outlives its batch; one that somehow did stops
-- counting after ten minutes. Without a hold the triggers behave as before.
DROP TRIGGER IF EXISTS `version_cards_insert`;
--> statement-breakpoint
CREATE TRIGGER `version_cards_insert` AFTER INSERT ON `cards` BEGIN UPDATE meta SET value = value || '!' WHERE key = 'version:hold' AND value NOT LIKE '%!'; INSERT INTO meta (key, value) SELECT 'version:collection', lower(hex(randomblob(8))) WHERE NOT EXISTS (SELECT 1 FROM meta WHERE key = 'version:hold' AND value > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-10 minutes')) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `version_cards_delete`;
--> statement-breakpoint
CREATE TRIGGER `version_cards_delete` AFTER DELETE ON `cards` BEGIN UPDATE meta SET value = value || '!' WHERE key = 'version:hold' AND value NOT LIKE '%!'; INSERT INTO meta (key, value) SELECT 'version:collection', lower(hex(randomblob(8))) WHERE NOT EXISTS (SELECT 1 FROM meta WHERE key = 'version:hold' AND value > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-10 minutes')) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `version_printings_insert`;
--> statement-breakpoint
CREATE TRIGGER `version_printings_insert` AFTER INSERT ON `printings` BEGIN UPDATE meta SET value = value || '!' WHERE key = 'version:hold' AND value NOT LIKE '%!'; INSERT INTO meta (key, value) SELECT 'version:collection', lower(hex(randomblob(8))) WHERE NOT EXISTS (SELECT 1 FROM meta WHERE key = 'version:hold' AND value > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-10 minutes')) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `version_printings_delete`;
--> statement-breakpoint
CREATE TRIGGER `version_printings_delete` AFTER DELETE ON `printings` BEGIN UPDATE meta SET value = value || '!' WHERE key = 'version:hold' AND value NOT LIKE '%!'; INSERT INTO meta (key, value) SELECT 'version:collection', lower(hex(randomblob(8))) WHERE NOT EXISTS (SELECT 1 FROM meta WHERE key = 'version:hold' AND value > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-10 minutes')) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `version_cards_update`;
--> statement-breakpoint
CREATE TRIGGER `version_cards_update` AFTER UPDATE OF name, price_usd ON `cards` WHEN OLD.name IS NOT NEW.name OR OLD.price_usd IS NOT NEW.price_usd BEGIN UPDATE meta SET value = value || '!' WHERE key = 'version:hold' AND value NOT LIKE '%!'; INSERT INTO meta (key, value) SELECT 'version:collection', lower(hex(randomblob(8))) WHERE NOT EXISTS (SELECT 1 FROM meta WHERE key = 'version:hold' AND value > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-10 minutes')) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `version_printings_update`;
--> statement-breakpoint
CREATE TRIGGER `version_printings_update` AFTER UPDATE OF price_usd, price_usd_foil, price_usd_etched ON `printings` WHEN OLD.price_usd IS NOT NEW.price_usd OR OLD.price_usd_foil IS NOT NEW.price_usd_foil OR OLD.price_usd_etched IS NOT NEW.price_usd_etched BEGIN UPDATE meta SET value = value || '!' WHERE key = 'version:hold' AND value NOT LIKE '%!'; INSERT INTO meta (key, value) SELECT 'version:collection', lower(hex(randomblob(8))) WHERE NOT EXISTS (SELECT 1 FROM meta WHERE key = 'version:hold' AND value > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-10 minutes')) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
