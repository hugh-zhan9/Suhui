CREATE TABLE `vocab_contexts` (
	`id` text PRIMARY KEY NOT NULL,
	`vocab_id` text NOT NULL,
	`entry_id` text NOT NULL,
	`source` text NOT NULL,
	`sentence` text NOT NULL,
	`translation` text,
	`quote` text NOT NULL,
	`prefix` text DEFAULT '' NOT NULL,
	`suffix` text DEFAULT '' NOT NULL,
	`start_offset` integer,
	`end_offset` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer
);
--> statement-breakpoint
CREATE INDEX `idx_vocab_contexts_vocab_created` ON `vocab_contexts` (`vocab_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `idx_vocab_contexts_entry` ON `vocab_contexts` (`entry_id`);--> statement-breakpoint
CREATE INDEX `idx_vocab_contexts_updated_at` ON `vocab_contexts` (`updated_at`);--> statement-breakpoint
CREATE TABLE `vocab_items` (
	`id` text PRIMARY KEY NOT NULL,
	`lang` text NOT NULL,
	`term` text NOT NULL,
	`lemma` text NOT NULL,
	`phonetic` text,
	`dict_summary` text,
	`ai_note` text,
	`status` text DEFAULT 'new' NOT NULL,
	`review_count` integer DEFAULT 0 NOT NULL,
	`review_state` text,
	`due_at` integer,
	`last_reviewed_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `unq_vocab_items_lang_lemma` ON `vocab_items` (`lang`,`lemma`);--> statement-breakpoint
CREATE INDEX `idx_vocab_items_lang_status_updated` ON `vocab_items` (`lang`,`status`,`updated_at`);--> statement-breakpoint
CREATE INDEX `idx_vocab_items_due_at` ON `vocab_items` (`due_at`);--> statement-breakpoint
CREATE INDEX `idx_vocab_items_updated_at` ON `vocab_items` (`updated_at`);--> statement-breakpoint
CREATE TABLE `x_entry_replies` (
	`id` text PRIMARY KEY NOT NULL,
	`entry_id` text NOT NULL,
	`parent_id` text,
	`author_name` text NOT NULL,
	`author_handle` text NOT NULL,
	`author_avatar` text,
	`content_html` text NOT NULL,
	`media_json` text,
	`published_at` integer NOT NULL,
	`like_count` integer DEFAULT 0 NOT NULL,
	`reply_count` integer DEFAULT 0 NOT NULL,
	`fetched_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_x_entry_replies_entry_published` ON `x_entry_replies` (`entry_id`,`published_at`);