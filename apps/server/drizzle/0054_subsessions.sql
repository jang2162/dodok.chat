-- 서브세션(서브세션 스펙) — conversations 의 서브세션 칸, subsession_agents, delegation_members.subsession_id,
-- delegations.deadline_at null 허용(마감 없음)·gathered_by. 스냅숏(meta/0054_snapshot.json)은 생성기 출력 그대로다.
-- 손으로 고친 것 둘(delegations 다시 만들기 자리):
-- 1) 생성기가 낸 복사 줄 `INSERT INTO __new_delegations … SELECT … "gathered_by" … FROM delegations` 는 옛 표에 없는 새 열을
--    읽어 마이그레이션이 죽는다 — 복사는 옛 열만 하고 gathered_by 는 NULL 로 둔다.
-- 2) 마이그레이터는 트랜잭션 안에서 돌고 서버는 foreign_keys = ON 으로 연다 — `PRAGMA foreign_keys=OFF` 는 아무 일도 하지 않아
--    `DROP TABLE delegations` 의 암묵 DELETE 가 cascade 자식 delegation_members 를 조용히 지운다. 그래서 구성원 행을 TEMP 표로
--    옮겨 두고 비운 뒤 다시 만들고 되돌린다(0025 와 같은 방법). conversations 는 다시 만들지 않는다(ADD 만).
CREATE TABLE `subsession_agents` (
	`conversation_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`role` text NOT NULL,
	PRIMARY KEY(`conversation_id`, `agent_id`),
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TEMP TABLE `__park_delegation_members` AS SELECT * FROM `delegation_members`;--> statement-breakpoint
DELETE FROM `delegation_members`;--> statement-breakpoint
CREATE TABLE `__new_delegations` (
	`id` text PRIMARY KEY NOT NULL,
	`channel_id` text NOT NULL,
	`conversation_id` text NOT NULL,
	`thread_root_id` text,
	`delegator_agent_id` text NOT NULL,
	`delegator_run_id` text NOT NULL,
	`status` text NOT NULL,
	`deadline_at` integer,
	`timed_out` integer DEFAULT false NOT NULL,
	`wake_run_id` text,
	`result_text` text,
	`gathered_by` text,
	`created_at` integer NOT NULL,
	`closed_at` integer,
	FOREIGN KEY (`channel_id`) REFERENCES `channels`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`delegator_agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `__new_delegations`("id", "channel_id", "conversation_id", "thread_root_id", "delegator_agent_id", "delegator_run_id", "status", "deadline_at", "timed_out", "wake_run_id", "result_text", "gathered_by", "created_at", "closed_at") SELECT "id", "channel_id", "conversation_id", "thread_root_id", "delegator_agent_id", "delegator_run_id", "status", "deadline_at", "timed_out", "wake_run_id", "result_text", NULL, "created_at", "closed_at" FROM `delegations`;--> statement-breakpoint
DROP TABLE `delegations`;--> statement-breakpoint
ALTER TABLE `__new_delegations` RENAME TO `delegations`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
INSERT INTO `delegation_members`("delegation_id", "position", "agent_id", "run_id", "blocked_reason") SELECT "delegation_id", "position", "agent_id", "run_id", "blocked_reason" FROM `__park_delegation_members`;--> statement-breakpoint
DROP TABLE `__park_delegation_members`;--> statement-breakpoint
CREATE INDEX `delegations_conversation_status` ON `delegations` (`conversation_id`,`status`);--> statement-breakpoint
CREATE INDEX `delegations_delegator_run` ON `delegations` (`delegator_run_id`);--> statement-breakpoint
CREATE INDEX `delegations_wake_run` ON `delegations` (`wake_run_id`);--> statement-breakpoint
ALTER TABLE `conversations` ADD `parent_conversation_id` text REFERENCES conversations(id);--> statement-breakpoint
ALTER TABLE `conversations` ADD `origin_message_id` text;--> statement-breakpoint
ALTER TABLE `conversations` ADD `depth` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `conversations` ADD `brief` text;--> statement-breakpoint
ALTER TABLE `conversations` ADD `result_text` text;--> statement-breakpoint
ALTER TABLE `conversations` ADD `close_pending_run_id` text;--> statement-breakpoint
ALTER TABLE `conversations` ADD `attention_notified_at` integer;--> statement-breakpoint
CREATE INDEX `conversations_parent` ON `conversations` (`parent_conversation_id`);--> statement-breakpoint
ALTER TABLE `delegation_members` ADD `subsession_id` text;--> statement-breakpoint
CREATE INDEX `delegation_members_subsession` ON `delegation_members` (`subsession_id`);