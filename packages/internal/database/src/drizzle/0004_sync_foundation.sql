CREATE TABLE `replica_outbox` (
	`op_id` text PRIMARY KEY NOT NULL,
	`op_type` text NOT NULL,
	`entity_key` text NOT NULL,
	`payload_json` text NOT NULL,
	`hlc` text NOT NULL,
	`base_updated_at` integer,
	`status` text DEFAULT 'pending' NOT NULL,
	`retry_count` integer DEFAULT 0 NOT NULL,
	`next_retry_at` integer DEFAULT 0 NOT NULL,
	`last_error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_replica_outbox_status_retry` ON `replica_outbox` (`status`,`next_retry_at`);--> statement-breakpoint
CREATE TABLE `sync_change_log` (
	`seq` integer PRIMARY KEY NOT NULL,
	`entity` text NOT NULL,
	`entity_key` text NOT NULL,
	`action` text NOT NULL,
	`hlc` text NOT NULL,
	`origin_node_id` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_sync_change_log_entity_key` ON `sync_change_log` (`entity`,`entity_key`);--> statement-breakpoint
CREATE TABLE `sync_peer_state` (
	`key` text PRIMARY KEY NOT NULL,
	`cluster_server_id` text,
	`node_id` text,
	`hub_epoch` integer DEFAULT 1 NOT NULL,
	`current_seq` integer DEFAULT 0 NOT NULL,
	`last_applied_seq` integer DEFAULT 0 NOT NULL,
	`last_synced_at` integer,
	`last_error` text,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `collections` ADD `updated_at` integer;--> statement-breakpoint
ALTER TABLE `content_cluster_exclusions` ADD `updated_at` integer;--> statement-breakpoint
ALTER TABLE `content_cluster_exclusions` ADD `deleted_at` integer;--> statement-breakpoint
ALTER TABLE `entries` ADD `read_updated_at` integer;--> statement-breakpoint
ALTER TABLE `entries` ADD `local_synced_at` integer;--> statement-breakpoint
ALTER TABLE `entry_tags` ADD `updated_at` integer;--> statement-breakpoint
ALTER TABLE `entry_tags` ADD `deleted_at` integer;--> statement-breakpoint
ALTER TABLE `lists` ADD `updated_at` integer;--> statement-breakpoint
ALTER TABLE `reading_queue` ADD `deleted_at` integer;--> statement-breakpoint
ALTER TABLE `subscriptions` ADD `updated_at` integer;