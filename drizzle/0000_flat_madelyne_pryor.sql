CREATE TABLE `equity_snapshots` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`run_id` integer,
	`ts` text NOT NULL,
	`equity` real NOT NULL,
	`cash` real NOT NULL,
	`invested` real NOT NULL,
	`spy_price` real
);
--> statement-breakpoint
CREATE INDEX `equity_snapshots_ts` ON `equity_snapshots` (`ts`);--> statement-breakpoint
CREATE TABLE `events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`run_id` integer,
	`ts` text NOT NULL,
	`seq` integer NOT NULL,
	`type` text NOT NULL,
	`level` text NOT NULL,
	`symbol` text,
	`thesis_id` integer,
	`message` text NOT NULL,
	`data` text
);
--> statement-breakpoint
CREATE INDEX `events_run` ON `events` (`run_id`);--> statement-breakpoint
CREATE INDEX `events_symbol` ON `events` (`symbol`);--> statement-breakpoint
CREATE INDEX `events_thesis` ON `events` (`thesis_id`);--> statement-breakpoint
CREATE INDEX `events_type` ON `events` (`type`);--> statement-breakpoint
CREATE INDEX `events_ts` ON `events` (`ts`);--> statement-breakpoint
CREATE TABLE `lessons` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`thesis_id` integer NOT NULL,
	`symbol` text NOT NULL,
	`created_at` text NOT NULL,
	`outcome` text NOT NULL,
	`return_pct` real,
	`vs_spy_pct` real,
	`holding_days` real,
	`expected` text NOT NULL,
	`happened` text NOT NULL,
	`lesson` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `lessons_symbol` ON `lessons` (`symbol`);--> statement-breakpoint
CREATE INDEX `lessons_thesis` ON `lessons` (`thesis_id`);--> statement-breakpoint
CREATE TABLE `llm_calls` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`run_id` integer,
	`ts` text NOT NULL,
	`provider` text NOT NULL,
	`model` text NOT NULL,
	`tier` text NOT NULL,
	`purpose` text NOT NULL,
	`symbol` text,
	`thesis_id` integer,
	`system_prompt` text NOT NULL,
	`user_prompt` text NOT NULL,
	`raw_response` text,
	`parsed` text,
	`ok` integer NOT NULL,
	`error` text,
	`input_tokens` integer,
	`output_tokens` integer,
	`cost_usd` real,
	`latency_ms` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `llm_calls_run` ON `llm_calls` (`run_id`);--> statement-breakpoint
CREATE INDEX `llm_calls_thesis` ON `llm_calls` (`thesis_id`);--> statement-breakpoint
CREATE INDEX `llm_calls_ts` ON `llm_calls` (`ts`);--> statement-breakpoint
CREATE TABLE `news` (
	`id` integer PRIMARY KEY NOT NULL,
	`created_at` text NOT NULL,
	`headline` text NOT NULL,
	`summary` text NOT NULL,
	`source` text NOT NULL,
	`url` text NOT NULL,
	`symbols` text NOT NULL,
	`ingested_at` text NOT NULL,
	`run_id` integer
);
--> statement-breakpoint
CREATE INDEX `news_created` ON `news` (`created_at`);--> statement-breakpoint
CREATE TABLE `news_symbols` (
	`news_id` integer NOT NULL,
	`symbol` text NOT NULL,
	PRIMARY KEY(`news_id`, `symbol`)
);
--> statement-breakpoint
CREATE INDEX `news_symbols_symbol` ON `news_symbols` (`symbol`);--> statement-breakpoint
CREATE TABLE `orders` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`client_order_id` text NOT NULL,
	`alpaca_order_id` text,
	`thesis_id` integer NOT NULL,
	`run_id` integer NOT NULL,
	`symbol` text NOT NULL,
	`side` text NOT NULL,
	`role` text NOT NULL,
	`type` text NOT NULL,
	`qty` integer NOT NULL,
	`limit_price` real,
	`stop_price` real,
	`status` text NOT NULL,
	`submitted_at` text NOT NULL,
	`filled_at` text,
	`filled_qty` integer NOT NULL,
	`filled_avg_price` real,
	`raw` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `orders_client_order_id` ON `orders` (`client_order_id`);--> statement-breakpoint
CREATE INDEX `orders_thesis` ON `orders` (`thesis_id`);--> statement-breakpoint
CREATE INDEX `orders_run` ON `orders` (`run_id`);--> statement-breakpoint
CREATE INDEX `orders_symbol` ON `orders` (`symbol`);--> statement-breakpoint
CREATE TABLE `runs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`kind` text NOT NULL,
	`scheduled_for` text NOT NULL,
	`started_at` text,
	`finished_at` text,
	`status` text NOT NULL,
	`can_trade` integer NOT NULL,
	`summary` text,
	`error` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `runs_kind_slot` ON `runs` (`kind`,`scheduled_for`);--> statement-breakpoint
CREATE TABLE `settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `theses` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`symbol` text NOT NULL,
	`status` text NOT NULL,
	`direction` text NOT NULL,
	`created_at` text NOT NULL,
	`closed_at` text,
	`close_reason` text,
	`current_version` integer NOT NULL,
	`catalyst_price` real,
	`entry_price` real,
	`entry_stop_price` real,
	`entered_at` text,
	`qty` integer NOT NULL,
	`adds` integer NOT NULL,
	`exit_price` real
);
--> statement-breakpoint
CREATE UNIQUE INDEX `theses_one_open_per_symbol` ON `theses` (`symbol`) WHERE "theses"."status" != 'closed';--> statement-breakpoint
CREATE INDEX `theses_status` ON `theses` (`status`);--> statement-breakpoint
CREATE TABLE `thesis_reviews` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`thesis_id` integer NOT NULL,
	`run_id` integer NOT NULL,
	`ts` text NOT NULL,
	`version_reviewed` integer NOT NULL,
	`tier` text NOT NULL,
	`price` real,
	`verdict` text NOT NULL,
	`action` text NOT NULL,
	`trim_fraction` real,
	`what_changed` text NOT NULL,
	`reason` text NOT NULL,
	`confidence` real NOT NULL,
	`resulting_version` integer,
	`llm_call_id` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `thesis_reviews_thesis` ON `thesis_reviews` (`thesis_id`);--> statement-breakpoint
CREATE INDEX `thesis_reviews_run` ON `thesis_reviews` (`run_id`);--> statement-breakpoint
CREATE TABLE `thesis_versions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`thesis_id` integer NOT NULL,
	`version` integer NOT NULL,
	`created_at` text NOT NULL,
	`run_id` integer,
	`catalyst` text NOT NULL,
	`news_ids` text NOT NULL,
	`rationale` text NOT NULL,
	`horizon` text NOT NULL,
	`review_by` text NOT NULL,
	`entry_max_price` real NOT NULL,
	`target_price` real NOT NULL,
	`stop_price` real NOT NULL,
	`invalidation` text NOT NULL,
	`confidence` real NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `thesis_versions_unique` ON `thesis_versions` (`thesis_id`,`version`);