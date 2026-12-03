CREATE TABLE `captured_events` (
	`id` integer PRIMARY KEY NOT NULL,
	`received_at` integer NOT NULL,
	`method` text NOT NULL,
	`path` text NOT NULL,
	`status_code` integer,
	`latency_ms` integer NOT NULL,
	`body_size_bytes` integer NOT NULL,
	`is_truncated` integer DEFAULT false NOT NULL,
	`external_id` text,
	`source_ip` text
);
--> statement-breakpoint
CREATE INDEX `idx_captured_events_received_at` ON `captured_events` (`received_at`);--> statement-breakpoint
CREATE INDEX `idx_captured_events_status_code` ON `captured_events` (`status_code`);--> statement-breakpoint
CREATE TABLE `event_payloads` (
	`event_id` integer PRIMARY KEY NOT NULL,
	`headers_json` text NOT NULL,
	`query_params_json` text NOT NULL,
	`raw_body` text,
	`response_headers_json` text NOT NULL,
	`response_body` text,
	`content_type` text,
	FOREIGN KEY (`event_id`) REFERENCES `captured_events`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `replay_queue` (
	`id` integer PRIMARY KEY NOT NULL,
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
CREATE INDEX `idx_replay_queue_status_next_retry` ON `replay_queue` (`status`,`next_retry_at`);