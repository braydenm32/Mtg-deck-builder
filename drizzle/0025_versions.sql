-- Two values in `meta` that change whenever what they cover changes, whichever code wrote it
-- (src/lib/versions.ts). A random value, compared for equality only.
--   version:collection  your copies, and the card names and prices their totals are worked out from
--                       (the stored collection summary is kept under it)
--   version:data        your decks, wants, price alerts, imports and games (with version:collection,
--                       what the service worker's saved pages show: it saves them again only when
--                       it has changed)
CREATE TRIGGER `version_collection_items_insert` AFTER INSERT ON `collection_items` BEGIN INSERT INTO meta (key, value) VALUES ('version:collection', lower(hex(randomblob(8)))) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
CREATE TRIGGER `version_collection_items_update` AFTER UPDATE ON `collection_items` BEGIN INSERT INTO meta (key, value) VALUES ('version:collection', lower(hex(randomblob(8)))) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
CREATE TRIGGER `version_collection_items_delete` AFTER DELETE ON `collection_items` BEGIN INSERT INTO meta (key, value) VALUES ('version:collection', lower(hex(randomblob(8)))) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
CREATE TRIGGER `version_cards_insert` AFTER INSERT ON `cards` BEGIN INSERT INTO meta (key, value) VALUES ('version:collection', lower(hex(randomblob(8)))) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
CREATE TRIGGER `version_cards_delete` AFTER DELETE ON `cards` BEGIN INSERT INTO meta (key, value) VALUES ('version:collection', lower(hex(randomblob(8)))) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
CREATE TRIGGER `version_printings_insert` AFTER INSERT ON `printings` BEGIN INSERT INTO meta (key, value) VALUES ('version:collection', lower(hex(randomblob(8)))) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
CREATE TRIGGER `version_printings_delete` AFTER DELETE ON `printings` BEGIN INSERT INTO meta (key, value) VALUES ('version:collection', lower(hex(randomblob(8)))) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
CREATE TRIGGER `version_cards_update` AFTER UPDATE OF name, price_usd ON `cards` WHEN OLD.name IS NOT NEW.name OR OLD.price_usd IS NOT NEW.price_usd BEGIN INSERT INTO meta (key, value) VALUES ('version:collection', lower(hex(randomblob(8)))) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
CREATE TRIGGER `version_printings_update` AFTER UPDATE OF price_usd, price_usd_foil, price_usd_etched ON `printings` WHEN OLD.price_usd IS NOT NEW.price_usd OR OLD.price_usd_foil IS NOT NEW.price_usd_foil OR OLD.price_usd_etched IS NOT NEW.price_usd_etched BEGIN INSERT INTO meta (key, value) VALUES ('version:collection', lower(hex(randomblob(8)))) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
CREATE TRIGGER `version_decks_insert` AFTER INSERT ON `decks` BEGIN INSERT INTO meta (key, value) VALUES ('version:data', lower(hex(randomblob(8)))) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
CREATE TRIGGER `version_decks_update` AFTER UPDATE ON `decks` BEGIN INSERT INTO meta (key, value) VALUES ('version:data', lower(hex(randomblob(8)))) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
CREATE TRIGGER `version_decks_delete` AFTER DELETE ON `decks` BEGIN INSERT INTO meta (key, value) VALUES ('version:data', lower(hex(randomblob(8)))) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
CREATE TRIGGER `version_deck_cards_insert` AFTER INSERT ON `deck_cards` BEGIN INSERT INTO meta (key, value) VALUES ('version:data', lower(hex(randomblob(8)))) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
CREATE TRIGGER `version_deck_cards_update` AFTER UPDATE ON `deck_cards` BEGIN INSERT INTO meta (key, value) VALUES ('version:data', lower(hex(randomblob(8)))) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
CREATE TRIGGER `version_deck_cards_delete` AFTER DELETE ON `deck_cards` BEGIN INSERT INTO meta (key, value) VALUES ('version:data', lower(hex(randomblob(8)))) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
CREATE TRIGGER `version_wants_insert` AFTER INSERT ON `wants` BEGIN INSERT INTO meta (key, value) VALUES ('version:data', lower(hex(randomblob(8)))) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
CREATE TRIGGER `version_wants_update` AFTER UPDATE ON `wants` BEGIN INSERT INTO meta (key, value) VALUES ('version:data', lower(hex(randomblob(8)))) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
CREATE TRIGGER `version_wants_delete` AFTER DELETE ON `wants` BEGIN INSERT INTO meta (key, value) VALUES ('version:data', lower(hex(randomblob(8)))) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
CREATE TRIGGER `version_price_alerts_insert` AFTER INSERT ON `price_alerts` BEGIN INSERT INTO meta (key, value) VALUES ('version:data', lower(hex(randomblob(8)))) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
CREATE TRIGGER `version_price_alerts_update` AFTER UPDATE ON `price_alerts` BEGIN INSERT INTO meta (key, value) VALUES ('version:data', lower(hex(randomblob(8)))) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
CREATE TRIGGER `version_price_alerts_delete` AFTER DELETE ON `price_alerts` BEGIN INSERT INTO meta (key, value) VALUES ('version:data', lower(hex(randomblob(8)))) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
CREATE TRIGGER `version_import_batches_insert` AFTER INSERT ON `import_batches` BEGIN INSERT INTO meta (key, value) VALUES ('version:data', lower(hex(randomblob(8)))) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
CREATE TRIGGER `version_import_batches_update` AFTER UPDATE ON `import_batches` BEGIN INSERT INTO meta (key, value) VALUES ('version:data', lower(hex(randomblob(8)))) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
CREATE TRIGGER `version_import_batches_delete` AFTER DELETE ON `import_batches` BEGIN INSERT INTO meta (key, value) VALUES ('version:data', lower(hex(randomblob(8)))) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
CREATE TRIGGER `version_unmatched_rows_insert` AFTER INSERT ON `unmatched_rows` BEGIN INSERT INTO meta (key, value) VALUES ('version:data', lower(hex(randomblob(8)))) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
CREATE TRIGGER `version_unmatched_rows_update` AFTER UPDATE ON `unmatched_rows` BEGIN INSERT INTO meta (key, value) VALUES ('version:data', lower(hex(randomblob(8)))) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
CREATE TRIGGER `version_unmatched_rows_delete` AFTER DELETE ON `unmatched_rows` BEGIN INSERT INTO meta (key, value) VALUES ('version:data', lower(hex(randomblob(8)))) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
CREATE TRIGGER `version_games_insert` AFTER INSERT ON `games` BEGIN INSERT INTO meta (key, value) VALUES ('version:data', lower(hex(randomblob(8)))) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
CREATE TRIGGER `version_games_update` AFTER UPDATE ON `games` BEGIN INSERT INTO meta (key, value) VALUES ('version:data', lower(hex(randomblob(8)))) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
--> statement-breakpoint
CREATE TRIGGER `version_games_delete` AFTER DELETE ON `games` BEGIN INSERT INTO meta (key, value) VALUES ('version:data', lower(hex(randomblob(8)))) ON CONFLICT (key) DO UPDATE SET value = excluded.value; END;
