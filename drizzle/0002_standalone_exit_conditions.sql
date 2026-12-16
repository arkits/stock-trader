-- One-time data fix. Exit conditions are now fixed at the entry and each is enough alone to sell. These positions were
-- bought before that, with conditions that joined tests or only made sense on the entry day. Each gets a new version with
-- standalone conditions. A thesis that has been revised or closed since (or another database) is left alone.
INSERT INTO `thesis_versions` (`thesis_id`, `version`, `created_at`, `run_id`, `catalyst`, `news_ids`, `rationale`, `horizon`, `review_by`, `entry_max_price`, `target_price`, `stop_price`, `invalidation`, `confidence`)
SELECT v.`thesis_id`, v.`version` + 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NULL, v.`catalyst`, v.`news_ids`, v.`rationale`, v.`horizon`, v.`review_by`, v.`entry_max_price`, v.`target_price`, v.`stop_price`, '["A daily close below $322.67 (the close before the earnings gap)", "AI revenue outlook is withdrawn or cut"]', v.`confidence`
FROM `thesis_versions` v WHERE v.`thesis_id` = 1 AND v.`version` = 4 AND EXISTS (SELECT 1 FROM `theses` WHERE `id` = 1 AND `symbol` = 'AVGO' AND `status` = 'active' AND `current_version` = 4);
--> statement-breakpoint
UPDATE `theses` SET `current_version` = 5 WHERE `id` = 1 AND `symbol` = 'AVGO' AND `status` = 'active' AND `current_version` = 4;
--> statement-breakpoint
INSERT INTO `thesis_versions` (`thesis_id`, `version`, `created_at`, `run_id`, `catalyst`, `news_ids`, `rationale`, `horizon`, `review_by`, `entry_max_price`, `target_price`, `stop_price`, `invalidation`, `confidence`)
SELECT v.`thesis_id`, v.`version` + 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NULL, v.`catalyst`, v.`news_ids`, v.`rationale`, v.`horizon`, v.`review_by`, v.`entry_max_price`, v.`target_price`, v.`stop_price`, '["A daily close below $263 (below the recent pullback lows)", "Relative strength versus SPY over 20 days turns negative", "Any negative safety or label news on YUVIWEL or TransCon products"]', v.`confidence`
FROM `thesis_versions` v WHERE v.`thesis_id` = 8 AND v.`version` = 2 AND EXISTS (SELECT 1 FROM `theses` WHERE `id` = 8 AND `symbol` = 'ASND' AND `status` = 'active' AND `current_version` = 2);
--> statement-breakpoint
UPDATE `theses` SET `current_version` = 3 WHERE `id` = 8 AND `symbol` = 'ASND' AND `status` = 'active' AND `current_version` = 2;
--> statement-breakpoint
INSERT INTO `thesis_versions` (`thesis_id`, `version`, `created_at`, `run_id`, `catalyst`, `news_ids`, `rationale`, `horizon`, `review_by`, `entry_max_price`, `target_price`, `stop_price`, `invalidation`, `confidence`)
SELECT v.`thesis_id`, v.`version` + 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NULL, v.`catalyst`, v.`news_ids`, v.`rationale`, v.`horizon`, v.`review_by`, v.`entry_max_price`, v.`target_price`, v.`stop_price`, '["A daily close below $41.20, which would undercut the pullback and the 20-day average", "Relative strength vs SPY over 20 days turns negative", "Negative clinical, regulatory or legal news on a Roivant pipeline asset"]', v.`confidence`
FROM `thesis_versions` v WHERE v.`thesis_id` = 10 AND v.`version` = 3 AND EXISTS (SELECT 1 FROM `theses` WHERE `id` = 10 AND `symbol` = 'ROIV' AND `status` = 'active' AND `current_version` = 3);
--> statement-breakpoint
UPDATE `theses` SET `current_version` = 4 WHERE `id` = 10 AND `symbol` = 'ROIV' AND `status` = 'active' AND `current_version` = 3;
--> statement-breakpoint
INSERT INTO `thesis_versions` (`thesis_id`, `version`, `created_at`, `run_id`, `catalyst`, `news_ids`, `rationale`, `horizon`, `review_by`, `entry_max_price`, `target_price`, `stop_price`, `invalidation`, `confidence`)
SELECT v.`thesis_id`, v.`version` + 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NULL, v.`catalyst`, v.`news_ids`, v.`rationale`, v.`horizon`, v.`review_by`, v.`entry_max_price`, v.`target_price`, v.`stop_price`, '["A daily close below $330.03, the opening-range high it broke out of on 2026-12-15", "The AI compute agreement or the raised fiscal 2026 guidance is withdrawn or cut"]', v.`confidence`
FROM `thesis_versions` v WHERE v.`thesis_id` = 14 AND v.`version` = 1 AND EXISTS (SELECT 1 FROM `theses` WHERE `id` = 14 AND `symbol` = 'NET' AND `status` = 'active' AND `current_version` = 1);
--> statement-breakpoint
UPDATE `theses` SET `current_version` = 2 WHERE `id` = 14 AND `symbol` = 'NET' AND `status` = 'active' AND `current_version` = 1;
--> statement-breakpoint
INSERT INTO `thesis_versions` (`thesis_id`, `version`, `created_at`, `run_id`, `catalyst`, `news_ids`, `rationale`, `horizon`, `review_by`, `entry_max_price`, `target_price`, `stop_price`, `invalidation`, `confidence`)
SELECT v.`thesis_id`, v.`version` + 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NULL, v.`catalyst`, v.`news_ids`, v.`rationale`, v.`horizon`, v.`review_by`, v.`entry_max_price`, v.`target_price`, v.`stop_price`, '["A daily close below $21.43, the day-one opening-range low (the gap fails)", "Relative strength vs SPY over 20 days turns negative", "Any announcement contradicting the accelerated-approval path (for example, FDA pushback or a safety signal)"]', v.`confidence`
FROM `thesis_versions` v WHERE v.`thesis_id` = 16 AND v.`version` = 2 AND EXISTS (SELECT 1 FROM `theses` WHERE `id` = 16 AND `symbol` = 'RLAY' AND `status` = 'active' AND `current_version` = 2);
--> statement-breakpoint
UPDATE `theses` SET `current_version` = 3 WHERE `id` = 16 AND `symbol` = 'RLAY' AND `status` = 'active' AND `current_version` = 2;
