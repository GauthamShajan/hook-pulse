PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_replay_queue` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`source_event_id` integer,
	`target_url` text NOT NULL,
	`method` text NOT NULL,
	`headers_json` text NOT NULL,
	`body` text,
	`status` text DEFAULT 'PENDING' NOT NULL,
	`attempt_count` integer DEFAULT 0 NOT NULL,
	`max_attempts` integer DEFAULT 5 NOT NULL,
	`next_retry_at` integer,
	`last_status_code` integer,
	`last_latency_ms` integer,
	`last_response_headers_json` text,
	`last_response_body` text,
	`last_error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`source_event_id`) REFERENCES `captured_events`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
INSERT INTO `__new_replay_queue`("id", "source_event_id", "target_url", "method", "headers_json", "body", "status", "attempt_count", "max_attempts", "next_retry_at", "last_status_code", "last_latency_ms", "last_response_headers_json", "last_response_body", "last_error", "created_at", "updated_at") SELECT "id", "source_event_id", "target_url", "method", "headers_json", "body", "status", "attempt_count", "max_attempts", "next_retry_at", "last_status_code", "last_latency_ms", "last_response_headers_json", "last_response_body", "last_error", "created_at", "updated_at" FROM `replay_queue`;--> statement-breakpoint
DROP TABLE `replay_queue`;--> statement-breakpoint
ALTER TABLE `__new_replay_queue` RENAME TO `replay_queue`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `idx_replay_queue_status_next_retry` ON `replay_queue` (`status`,`next_retry_at`);