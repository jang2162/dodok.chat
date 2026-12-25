CREATE TABLE "account" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"account_id" text COLLATE "C" NOT NULL,
	"provider_id" text COLLATE "C" NOT NULL,
	"user_id" uuid NOT NULL,
	"access_token" text COLLATE "C",
	"refresh_token" text COLLATE "C",
	"id_token" text COLLATE "C",
	"access_token_expires_at" timestamp (3) with time zone,
	"refresh_token_expires_at" timestamp (3) with time zone,
	"scope" text COLLATE "C",
	"password" text COLLATE "C",
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_sessions" (
	"org_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"channel_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"session_key" text COLLATE "C" NOT NULL,
	"prompt_revision_at_start" integer NOT NULL,
	"instructions_revision_at_start" integer DEFAULT 0 NOT NULL,
	"provider_session_id" text COLLATE "C",
	"history_cursor" text COLLATE "C",
	"last_synced_at" timestamp (3) with time zone,
	"thread_root_id" uuid,
	"reactions_seen_at" timestamp (3) with time zone,
	"thread_replies_seen_at" timestamp (3) with time zone,
	"delivered_up_to" timestamp (3) with time zone,
	"edits_seen_at" timestamp (3) with time zone
);
--> statement-breakpoint
CREATE TABLE "agents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"provider" text COLLATE "C" NOT NULL,
	"provider_agent_id" text COLLATE "C" NOT NULL,
	"handle" text COLLATE "C" NOT NULL,
	"name" text COLLATE "C" NOT NULL,
	"avatar_url" text COLLATE "C",
	"base_prompt" text COLLATE "C",
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp (3) with time zone NOT NULL,
	"runner_token_id" uuid,
	"gateway_id" uuid,
	"archived_at" timestamp (3) with time zone,
	"dm_access" text COLLATE "C" DEFAULT 'admins' NOT NULL,
	"program" text COLLATE "C",
	"runner_project_id" uuid,
	"runner_bot" jsonb,
	"disallowed_tools_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"allow_outside_workdir" boolean DEFAULT false NOT NULL,
	"session_default_model" text COLLATE "C",
	"session_default_effort" text COLLATE "C",
	"session_default_permission_mode" text COLLATE "C",
	"created_by" uuid,
	"instructions_revision" integer DEFAULT 0 NOT NULL,
	"run_timeout_minutes" integer,
	"hidden_at" timestamp (3) with time zone,
	CONSTRAINT "agents_org_id_id" UNIQUE("org_id","id")
);
--> statement-breakpoint
CREATE TABLE "approvals" (
	"org_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"provider_approval_id" text COLLATE "C" NOT NULL,
	"kind" text COLLATE "C" NOT NULL,
	"channel_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"run_id" uuid,
	"tool_call_id" text COLLATE "C",
	"tool_name" text COLLATE "C",
	"plugin_id" text COLLATE "C",
	"title" text COLLATE "C" NOT NULL,
	"description" text COLLATE "C",
	"detail" text COLLATE "C",
	"severity" text COLLATE "C" NOT NULL,
	"allowed_decisions_json" jsonb NOT NULL,
	"url_path" text COLLATE "C",
	"status" text COLLATE "C" NOT NULL,
	"decision" text COLLATE "C",
	"reason" text COLLATE "C",
	"decided_by" uuid,
	"decided_at" timestamp (3) with time zone,
	"expires_at" timestamp (3) with time zone NOT NULL,
	"created_at" timestamp (3) with time zone NOT NULL,
	"connection_id" uuid,
	"requested_by" uuid
);
--> statement-breakpoint
CREATE TABLE "attachments" (
	"org_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"channel_id" uuid NOT NULL,
	"uploader_type" text COLLATE "C" NOT NULL,
	"uploader_id" uuid,
	"gateway_id" uuid,
	"kind" text COLLATE "C" NOT NULL,
	"name" text COLLATE "C" NOT NULL,
	"mime" text COLLATE "C" NOT NULL,
	"size" integer NOT NULL,
	"width" integer,
	"height" integer,
	"sha256" text COLLATE "C" NOT NULL,
	"message_id" uuid,
	"created_at" timestamp (3) with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "automations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"name" text COLLATE "C" NOT NULL,
	"channel_id" uuid NOT NULL,
	"conversation_id" uuid,
	"kind" text COLLATE "C" NOT NULL,
	"body_md" text COLLATE "C" NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"schedule_json" jsonb,
	"next_run_at" timestamp (3) with time zone,
	"token_hash" text COLLATE "C",
	"token_prefix" text COLLATE "C",
	"last_run_at" timestamp (3) with time zone,
	"last_status" text COLLATE "C",
	"created_by" uuid NOT NULL,
	"created_at" timestamp (3) with time zone NOT NULL,
	"updated_at" timestamp (3) with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bridge_tokens" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"label" text COLLATE "C" NOT NULL,
	"hash" text COLLATE "C" NOT NULL,
	"prefix" text COLLATE "C" NOT NULL,
	"created_at" timestamp (3) with time zone NOT NULL,
	"last_used_at" timestamp (3) with time zone,
	"revoked_at" timestamp (3) with time zone,
	"gateway_id" uuid NOT NULL,
	"hidden_at" timestamp (3) with time zone
);
--> statement-breakpoint
CREATE TABLE "channel_members" (
	"org_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"channel_id" uuid NOT NULL,
	"member_type" text COLLATE "C" NOT NULL,
	"member_id" uuid NOT NULL,
	"prompt_override" text COLLATE "C",
	"auto_respond" boolean DEFAULT false NOT NULL,
	"aliases_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"role" text COLLATE "C",
	"joined_at" timestamp (3) with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "channels" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"name" text COLLATE "C" NOT NULL,
	"topic" text COLLATE "C",
	"prompt" text COLLATE "C",
	"relay_policy_json" jsonb NOT NULL,
	"visibility" text COLLATE "C" NOT NULL,
	"created_by" uuid NOT NULL,
	"last_seq" integer DEFAULT 0 NOT NULL,
	"prompt_revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp (3) with time zone NOT NULL,
	"archived_at" timestamp (3) with time zone,
	"session_policy_json" jsonb DEFAULT '{"create":"members"}'::jsonb NOT NULL,
	"kind" text COLLATE "C" DEFAULT 'channel' NOT NULL,
	"dm_owner_id" uuid,
	"dm_agent_id" uuid,
	"direct_key" text COLLATE "C",
	"hidden_at" timestamp (3) with time zone,
	CONSTRAINT "channels_org_id_id" UNIQUE("org_id","id")
);
--> statement-breakpoint
CREATE TABLE "component_interactions" (
	"org_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"message_id" uuid NOT NULL,
	"component_id" text COLLATE "C" NOT NULL,
	"user_id" uuid NOT NULL,
	"block_id" text COLLATE "C",
	"item_id" text COLLATE "C" NOT NULL,
	"values_json" jsonb NOT NULL,
	"created_at" timestamp (3) with time zone NOT NULL,
	"delivered_at" timestamp (3) with time zone
);
--> statement-breakpoint
CREATE TABLE "conversation_agent_settings" (
	"org_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"model" text COLLATE "C",
	"effort" text COLLATE "C",
	"permission_mode" text COLLATE "C",
	"updated_by" uuid,
	"updated_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "conversation_agent_settings_org_id_conversation_id_agent_id_pk" PRIMARY KEY("org_id","conversation_id","agent_id")
);
--> statement-breakpoint
CREATE TABLE "conversation_agents" (
	"org_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"invited_by" uuid,
	"invited_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "conversation_agents_org_id_conversation_id_agent_id_pk" PRIMARY KEY("org_id","conversation_id","agent_id")
);
--> statement-breakpoint
CREATE TABLE "conversation_reads" (
	"org_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"last_read_seq" integer NOT NULL,
	"updated_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "conversation_reads_org_id_user_id_conversation_id_pk" PRIMARY KEY("org_id","user_id","conversation_id")
);
--> statement-breakpoint
CREATE TABLE "conversations" (
	"org_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"channel_id" uuid NOT NULL,
	"title" text COLLATE "C" NOT NULL,
	"title_source" text COLLATE "C" NOT NULL,
	"created_by_type" text COLLATE "C" NOT NULL,
	"created_by_id" uuid NOT NULL,
	"created_at" timestamp (3) with time zone NOT NULL,
	"last_message_at" timestamp (3) with time zone,
	"last_seq" integer DEFAULT 0 NOT NULL,
	"closed_at" timestamp (3) with time zone,
	"closed_by" uuid,
	"hidden_at" timestamp (3) with time zone,
	"parent_conversation_id" uuid,
	"origin_message_id" uuid,
	"depth" integer DEFAULT 0 NOT NULL,
	"brief" text COLLATE "C",
	"result_text" text COLLATE "C",
	"close_pending_run_id" uuid,
	"attention_notified_at" timestamp (3) with time zone,
	CONSTRAINT "conversations_org_id_id" UNIQUE("org_id","id")
);
--> statement-breakpoint
CREATE TABLE "delegation_members" (
	"org_id" uuid NOT NULL,
	"delegation_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"agent_id" uuid NOT NULL,
	"run_id" uuid,
	"subsession_id" uuid,
	"blocked_reason" text COLLATE "C",
	CONSTRAINT "delegation_members_org_id_delegation_id_position_pk" PRIMARY KEY("org_id","delegation_id","position")
);
--> statement-breakpoint
CREATE TABLE "delegations" (
	"org_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"channel_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"thread_root_id" uuid,
	"delegator_agent_id" uuid NOT NULL,
	"delegator_run_id" uuid NOT NULL,
	"status" text COLLATE "C" NOT NULL,
	"deadline_at" timestamp (3) with time zone,
	"timed_out" boolean DEFAULT false NOT NULL,
	"wake_run_id" uuid,
	"result_text" text COLLATE "C",
	"gathered_by" uuid,
	"created_at" timestamp (3) with time zone NOT NULL,
	"closed_at" timestamp (3) with time zone,
	CONSTRAINT "delegations_org_id_id" UNIQUE("org_id","id")
);
--> statement-breakpoint
CREATE TABLE "gateways" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"name" text COLLATE "C" NOT NULL,
	"url" text COLLATE "C" NOT NULL,
	"token" text COLLATE "C" NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"owner_user_id" uuid,
	"approved_at" timestamp (3) with time zone,
	"approved_by" uuid,
	"last_version" text COLLATE "C",
	"created_at" timestamp (3) with time zone NOT NULL,
	"updated_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "gateways_org_id_id" UNIQUE("org_id","id")
);
--> statement-breakpoint
CREATE TABLE "invites" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"kind" text COLLATE "C" NOT NULL,
	"role" text COLLATE "C",
	"target_user_id" uuid,
	"token_hash" text COLLATE "C" NOT NULL,
	"prefix" text COLLATE "C" NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp (3) with time zone NOT NULL,
	"expires_at" timestamp (3) with time zone NOT NULL,
	"used_at" timestamp (3) with time zone,
	"used_by" uuid,
	"revoked_at" timestamp (3) with time zone
);
--> statement-breakpoint
CREATE TABLE "memberships" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" text COLLATE "C" NOT NULL,
	"deactivated_at" timestamp (3) with time zone,
	"hidden_at" timestamp (3) with time zone
);
--> statement-breakpoint
CREATE TABLE "message_reactions" (
	"org_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"emoji" text COLLATE "C" NOT NULL,
	"position" bigint GENERATED ALWAYS AS IDENTITY (sequence name "message_reactions_position_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"created_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "message_reactions_org_id_message_id_user_id_emoji_pk" PRIMARY KEY("org_id","message_id","user_id","emoji")
);
--> statement-breakpoint
CREATE TABLE "messages" (
	"org_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"channel_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"kind" text COLLATE "C" NOT NULL,
	"author_type" text COLLATE "C" NOT NULL,
	"author_id" uuid,
	"body_md" text COLLATE "C" NOT NULL,
	"mentions_json" jsonb NOT NULL,
	"attachments_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"components_json" jsonb,
	"component_state_json" jsonb,
	"system_meta_json" jsonb,
	"reply_to" uuid,
	"run_id" uuid,
	"client_msg_id" text COLLATE "C",
	"external_id" text COLLATE "C",
	"thread_root_id" uuid,
	"also_in_channel" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp (3) with time zone NOT NULL,
	"edited_at" timestamp (3) with time zone,
	"deleted_at" timestamp (3) with time zone,
	"deleted_by" uuid,
	CONSTRAINT "messages_org_id_id" UNIQUE("org_id","id")
);
--> statement-breakpoint
CREATE TABLE "ops_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"kind" text COLLATE "C" NOT NULL,
	"severity" text COLLATE "C" NOT NULL,
	"key" text COLLATE "C" NOT NULL,
	"detail_json" jsonb NOT NULL,
	"count" integer DEFAULT 1 NOT NULL,
	"first_at" timestamp (3) with time zone NOT NULL,
	"last_at" timestamp (3) with time zone NOT NULL,
	"resolved_at" timestamp (3) with time zone,
	"acked_at" timestamp (3) with time zone
);
--> statement-breakpoint
CREATE TABLE "personal_tokens" (
	"org_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"label" text COLLATE "C" NOT NULL,
	"hash" text COLLATE "C" NOT NULL,
	"prefix" text COLLATE "C" NOT NULL,
	"created_at" timestamp (3) with time zone NOT NULL,
	"last_used_at" timestamp (3) with time zone,
	"revoked_at" timestamp (3) with time zone,
	"hidden_at" timestamp (3) with time zone
);
--> statement-breakpoint
CREATE TABLE "push_devices" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"session_id" text COLLATE "C" NOT NULL,
	"platform" text COLLATE "C" NOT NULL,
	"token" text COLLATE "C" NOT NULL,
	"app_id" text COLLATE "C" NOT NULL,
	"environment" text COLLATE "C",
	"created_at" timestamp (3) with time zone NOT NULL,
	"last_seen_at" timestamp (3) with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "push_subscriptions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"session_id" text COLLATE "C" NOT NULL,
	"endpoint" text COLLATE "C" NOT NULL,
	"keys_json" jsonb NOT NULL,
	"user_agent" text COLLATE "C",
	"created_at" timestamp (3) with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "run_events" (
	"org_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"type" text COLLATE "C" NOT NULL,
	"payload_json" jsonb NOT NULL,
	"created_at" timestamp (3) with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "runner_projects" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"runner_token_id" uuid NOT NULL,
	"root_id" text COLLATE "C" NOT NULL,
	"rel_path" text COLLATE "C" NOT NULL,
	"label" text COLLATE "C" NOT NULL,
	"created_by" uuid,
	"created_at" timestamp (3) with time zone NOT NULL,
	"archived_at" timestamp (3) with time zone,
	"parent_project_id" uuid,
	"branch" text COLLATE "C",
	"is_git" boolean DEFAULT false NOT NULL,
	"worktree_cleanup" text COLLATE "C",
	"hidden_at" timestamp (3) with time zone,
	CONSTRAINT "runner_projects_org_id_id" UNIQUE("org_id","id")
);
--> statement-breakpoint
CREATE TABLE "runner_settings" (
	"org_id" uuid NOT NULL,
	"runner_token_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"settings_json" text COLLATE "C" NOT NULL,
	"updated_at" timestamp (3) with time zone NOT NULL,
	"updated_by" uuid,
	"seen_ceiling_root_ids_json" text COLLATE "C" DEFAULT '[]' NOT NULL,
	"ceiling_json" text COLLATE "C",
	CONSTRAINT "runner_settings_org_id_runner_token_id_pk" PRIMARY KEY("org_id","runner_token_id")
);
--> statement-breakpoint
CREATE TABLE "runner_tokens" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"label" text COLLATE "C" NOT NULL,
	"hash" text COLLATE "C" NOT NULL,
	"prefix" text COLLATE "C" NOT NULL,
	"owner_user_id" uuid,
	"created_at" timestamp (3) with time zone NOT NULL,
	"last_used_at" timestamp (3) with time zone,
	"revoked_at" timestamp (3) with time zone,
	"update_queued_at" timestamp (3) with time zone,
	"update_queued_by" uuid,
	"hidden_at" timestamp (3) with time zone,
	CONSTRAINT "runner_tokens_org_id_id" UNIQUE("org_id","id")
);
--> statement-breakpoint
CREATE TABLE "runs" (
	"org_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"channel_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"trigger_kind" text COLLATE "C" NOT NULL,
	"trigger_message_id" uuid,
	"trigger_interaction_id" uuid,
	"root_message_id" uuid NOT NULL,
	"relay_depth" integer DEFAULT 0 NOT NULL,
	"parent_run_id" uuid,
	"session_key" text COLLATE "C" NOT NULL,
	"provider_run_id" text COLLATE "C",
	"status" text COLLATE "C" NOT NULL,
	"has_canonical" boolean DEFAULT false NOT NULL,
	"final_source" text COLLATE "C",
	"usage_json" jsonb,
	"error_json" jsonb,
	"relay_hash" text COLLATE "C",
	"thread_root_id" uuid,
	"connection_id" uuid,
	"requested_by" uuid,
	"background_origin_run_id" uuid,
	"created_at" timestamp (3) with time zone NOT NULL,
	"started_at" timestamp (3) with time zone,
	"ended_at" timestamp (3) with time zone,
	CONSTRAINT "runs_org_id_id" UNIQUE("org_id","id")
);
--> statement-breakpoint
CREATE TABLE "session" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"expires_at" timestamp (3) with time zone NOT NULL,
	"token" text COLLATE "C" NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone NOT NULL,
	"ip_address" text COLLATE "C",
	"user_agent" text COLLATE "C",
	"user_id" uuid NOT NULL,
	CONSTRAINT "session_token_unique" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE "sqlite_import" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"files" text COLLATE "C" NOT NULL,
	"digest" text COLLATE "C" NOT NULL,
	"tables" jsonb NOT NULL,
	"imported_at" timestamp (3) with time zone NOT NULL,
	"served_at" timestamp (3) with time zone
);
--> statement-breakpoint
CREATE TABLE "subsession_agents" (
	"org_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"role" text COLLATE "C" NOT NULL,
	CONSTRAINT "subsession_agents_org_id_conversation_id_agent_id_pk" PRIMARY KEY("org_id","conversation_id","agent_id")
);
--> statement-breakpoint
CREATE TABLE "user" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text COLLATE "C" NOT NULL,
	"email" text COLLATE "C" NOT NULL,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text COLLATE "C",
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_email_unique" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE "user_session_layouts" (
	"org_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"layout_json" jsonb NOT NULL,
	"updated_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "user_session_layouts_org_id_user_id_channel_id_pk" PRIMARY KEY("org_id","user_id","channel_id")
);
--> statement-breakpoint
CREATE TABLE "user_sidebar_layouts" (
	"org_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"layout_json" jsonb NOT NULL,
	"updated_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "user_sidebar_layouts_org_id_user_id_pk" PRIMARY KEY("org_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"handle" text COLLATE "C" NOT NULL,
	"display_name" text COLLATE "C" NOT NULL,
	"email" text COLLATE "C",
	"auth_provider" text COLLATE "C" NOT NULL,
	"avatar_url" text COLLATE "C",
	"created_at" timestamp (3) with time zone NOT NULL,
	"status_mode" text COLLATE "C" DEFAULT 'auto' NOT NULL,
	"status_mode_until" timestamp (3) with time zone,
	"status_emoji" text COLLATE "C",
	"status_text" text COLLATE "C",
	"status_text_until" timestamp (3) with time zone,
	"dnd_allow_approvals" boolean DEFAULT true NOT NULL,
	CONSTRAINT "users_org_id_id_pk" PRIMARY KEY("org_id","id")
);
--> statement-breakpoint
CREATE TABLE "verification" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"identifier" text COLLATE "C" NOT NULL,
	"value" text COLLATE "C" NOT NULL,
	"expires_at" timestamp (3) with time zone NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workspaces" (
	"org_id" uuid PRIMARY KEY NOT NULL,
	"name" text COLLATE "C" NOT NULL,
	"created_at" timestamp (3) with time zone NOT NULL,
	"ops_json" text COLLATE "C" DEFAULT '{}' NOT NULL
);
--> statement-breakpoint
ALTER TABLE "account" ADD CONSTRAINT "account_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_sessions" ADD CONSTRAINT "agent_sessions_org_id_channel_id_channels_org_id_id_fk" FOREIGN KEY ("org_id","channel_id") REFERENCES "public"."channels"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_sessions" ADD CONSTRAINT "agent_sessions_org_id_conversation_id_conversations_org_id_id_fk" FOREIGN KEY ("org_id","conversation_id") REFERENCES "public"."conversations"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_sessions" ADD CONSTRAINT "agent_sessions_org_id_agent_id_agents_org_id_id_fk" FOREIGN KEY ("org_id","agent_id") REFERENCES "public"."agents"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_org_id_workspaces_org_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."workspaces"("org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_org_id_runner_token_id_runner_tokens_org_id_id_fk" FOREIGN KEY ("org_id","runner_token_id") REFERENCES "public"."runner_tokens"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_org_id_gateway_id_gateways_org_id_id_fk" FOREIGN KEY ("org_id","gateway_id") REFERENCES "public"."gateways"("org_id","id") ON DELETE SET NULL ("gateway_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_org_id_runner_project_id_runner_projects_org_id_id_fk" FOREIGN KEY ("org_id","runner_project_id") REFERENCES "public"."runner_projects"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_org_id_created_by_users_org_id_id_fk" FOREIGN KEY ("org_id","created_by") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_org_id_conversation_id_conversations_org_id_id_fk" FOREIGN KEY ("org_id","conversation_id") REFERENCES "public"."conversations"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_org_id_channel_id_channels_org_id_id_fk" FOREIGN KEY ("org_id","channel_id") REFERENCES "public"."channels"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_org_id_agent_id_agents_org_id_id_fk" FOREIGN KEY ("org_id","agent_id") REFERENCES "public"."agents"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_org_id_run_id_runs_org_id_id_fk" FOREIGN KEY ("org_id","run_id") REFERENCES "public"."runs"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_org_id_channel_id_channels_org_id_id_fk" FOREIGN KEY ("org_id","channel_id") REFERENCES "public"."channels"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_org_id_gateway_id_gateways_org_id_id_fk" FOREIGN KEY ("org_id","gateway_id") REFERENCES "public"."gateways"("org_id","id") ON DELETE SET NULL ("gateway_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_org_id_message_id_messages_org_id_id_fk" FOREIGN KEY ("org_id","message_id") REFERENCES "public"."messages"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automations" ADD CONSTRAINT "automations_org_id_workspaces_org_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."workspaces"("org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automations" ADD CONSTRAINT "automations_org_id_channel_id_channels_org_id_id_fk" FOREIGN KEY ("org_id","channel_id") REFERENCES "public"."channels"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automations" ADD CONSTRAINT "automations_org_id_conversation_id_conversations_org_id_id_fk" FOREIGN KEY ("org_id","conversation_id") REFERENCES "public"."conversations"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automations" ADD CONSTRAINT "automations_org_id_created_by_users_org_id_id_fk" FOREIGN KEY ("org_id","created_by") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bridge_tokens" ADD CONSTRAINT "bridge_tokens_org_id_workspaces_org_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."workspaces"("org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bridge_tokens" ADD CONSTRAINT "bridge_tokens_org_id_gateway_id_gateways_org_id_id_fk" FOREIGN KEY ("org_id","gateway_id") REFERENCES "public"."gateways"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_members" ADD CONSTRAINT "channel_members_org_id_channel_id_channels_org_id_id_fk" FOREIGN KEY ("org_id","channel_id") REFERENCES "public"."channels"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channels" ADD CONSTRAINT "channels_org_id_workspaces_org_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."workspaces"("org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channels" ADD CONSTRAINT "channels_org_id_created_by_users_org_id_id_fk" FOREIGN KEY ("org_id","created_by") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channels" ADD CONSTRAINT "channels_org_id_dm_owner_id_users_org_id_id_fk" FOREIGN KEY ("org_id","dm_owner_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channels" ADD CONSTRAINT "channels_org_id_dm_agent_id_agents_org_id_id_fk" FOREIGN KEY ("org_id","dm_agent_id") REFERENCES "public"."agents"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "component_interactions" ADD CONSTRAINT "component_interactions_org_id_message_id_messages_org_id_id_fk" FOREIGN KEY ("org_id","message_id") REFERENCES "public"."messages"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "component_interactions" ADD CONSTRAINT "component_interactions_org_id_user_id_users_org_id_id_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_agent_settings" ADD CONSTRAINT "conversation_agent_settings_org_id_conversation_id_conversations_org_id_id_fk" FOREIGN KEY ("org_id","conversation_id") REFERENCES "public"."conversations"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_agent_settings" ADD CONSTRAINT "conversation_agent_settings_org_id_agent_id_agents_org_id_id_fk" FOREIGN KEY ("org_id","agent_id") REFERENCES "public"."agents"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_agent_settings" ADD CONSTRAINT "conversation_agent_settings_org_id_updated_by_users_org_id_id_fk" FOREIGN KEY ("org_id","updated_by") REFERENCES "public"."users"("org_id","id") ON DELETE SET NULL ("updated_by") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_agents" ADD CONSTRAINT "conversation_agents_org_id_conversation_id_conversations_org_id_id_fk" FOREIGN KEY ("org_id","conversation_id") REFERENCES "public"."conversations"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_agents" ADD CONSTRAINT "conversation_agents_org_id_agent_id_agents_org_id_id_fk" FOREIGN KEY ("org_id","agent_id") REFERENCES "public"."agents"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_agents" ADD CONSTRAINT "conversation_agents_org_id_invited_by_users_org_id_id_fk" FOREIGN KEY ("org_id","invited_by") REFERENCES "public"."users"("org_id","id") ON DELETE SET NULL ("invited_by") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_reads" ADD CONSTRAINT "conversation_reads_org_id_user_id_users_org_id_id_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."users"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_reads" ADD CONSTRAINT "conversation_reads_org_id_conversation_id_conversations_org_id_id_fk" FOREIGN KEY ("org_id","conversation_id") REFERENCES "public"."conversations"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_org_id_channel_id_channels_org_id_id_fk" FOREIGN KEY ("org_id","channel_id") REFERENCES "public"."channels"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_org_id_parent_conversation_id_conversations_org_id_id_fk" FOREIGN KEY ("org_id","parent_conversation_id") REFERENCES "public"."conversations"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delegation_members" ADD CONSTRAINT "delegation_members_org_id_delegation_id_delegations_org_id_id_fk" FOREIGN KEY ("org_id","delegation_id") REFERENCES "public"."delegations"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delegations" ADD CONSTRAINT "delegations_org_id_channel_id_channels_org_id_id_fk" FOREIGN KEY ("org_id","channel_id") REFERENCES "public"."channels"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delegations" ADD CONSTRAINT "delegations_org_id_conversation_id_conversations_org_id_id_fk" FOREIGN KEY ("org_id","conversation_id") REFERENCES "public"."conversations"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delegations" ADD CONSTRAINT "delegations_org_id_delegator_agent_id_agents_org_id_id_fk" FOREIGN KEY ("org_id","delegator_agent_id") REFERENCES "public"."agents"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gateways" ADD CONSTRAINT "gateways_org_id_workspaces_org_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."workspaces"("org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gateways" ADD CONSTRAINT "gateways_org_id_owner_user_id_users_org_id_id_fk" FOREIGN KEY ("org_id","owner_user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gateways" ADD CONSTRAINT "gateways_org_id_approved_by_users_org_id_id_fk" FOREIGN KEY ("org_id","approved_by") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invites" ADD CONSTRAINT "invites_org_id_workspaces_org_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."workspaces"("org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invites" ADD CONSTRAINT "invites_org_id_target_user_id_users_org_id_id_fk" FOREIGN KEY ("org_id","target_user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invites" ADD CONSTRAINT "invites_org_id_created_by_users_org_id_id_fk" FOREIGN KEY ("org_id","created_by") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_org_id_workspaces_org_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."workspaces"("org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_org_id_user_id_users_org_id_id_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_reactions" ADD CONSTRAINT "message_reactions_org_id_message_id_messages_org_id_id_fk" FOREIGN KEY ("org_id","message_id") REFERENCES "public"."messages"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_reactions" ADD CONSTRAINT "message_reactions_org_id_user_id_users_org_id_id_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."users"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_org_id_channel_id_channels_org_id_id_fk" FOREIGN KEY ("org_id","channel_id") REFERENCES "public"."channels"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_org_id_conversation_id_conversations_org_id_id_fk" FOREIGN KEY ("org_id","conversation_id") REFERENCES "public"."conversations"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ops_events" ADD CONSTRAINT "ops_events_org_id_workspaces_org_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."workspaces"("org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "personal_tokens" ADD CONSTRAINT "personal_tokens_org_id_user_id_users_org_id_id_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "push_devices" ADD CONSTRAINT "push_devices_session_id_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."session"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "push_devices" ADD CONSTRAINT "push_devices_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_session_id_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."session"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_events" ADD CONSTRAINT "run_events_org_id_run_id_runs_org_id_id_fk" FOREIGN KEY ("org_id","run_id") REFERENCES "public"."runs"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_projects" ADD CONSTRAINT "runner_projects_org_id_workspaces_org_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."workspaces"("org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_projects" ADD CONSTRAINT "runner_projects_org_id_runner_token_id_runner_tokens_org_id_id_fk" FOREIGN KEY ("org_id","runner_token_id") REFERENCES "public"."runner_tokens"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_projects" ADD CONSTRAINT "runner_projects_org_id_created_by_users_org_id_id_fk" FOREIGN KEY ("org_id","created_by") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_projects" ADD CONSTRAINT "runner_projects_org_id_parent_project_id_runner_projects_org_id_id_fk" FOREIGN KEY ("org_id","parent_project_id") REFERENCES "public"."runner_projects"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_settings" ADD CONSTRAINT "runner_settings_org_id_runner_token_id_runner_tokens_org_id_id_fk" FOREIGN KEY ("org_id","runner_token_id") REFERENCES "public"."runner_tokens"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_settings" ADD CONSTRAINT "runner_settings_org_id_updated_by_users_org_id_id_fk" FOREIGN KEY ("org_id","updated_by") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_tokens" ADD CONSTRAINT "runner_tokens_org_id_workspaces_org_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."workspaces"("org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_tokens" ADD CONSTRAINT "runner_tokens_org_id_owner_user_id_users_org_id_id_fk" FOREIGN KEY ("org_id","owner_user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_tokens" ADD CONSTRAINT "runner_tokens_org_id_update_queued_by_users_org_id_id_fk" FOREIGN KEY ("org_id","update_queued_by") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_org_id_channel_id_channels_org_id_id_fk" FOREIGN KEY ("org_id","channel_id") REFERENCES "public"."channels"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_org_id_conversation_id_conversations_org_id_id_fk" FOREIGN KEY ("org_id","conversation_id") REFERENCES "public"."conversations"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_org_id_agent_id_agents_org_id_id_fk" FOREIGN KEY ("org_id","agent_id") REFERENCES "public"."agents"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subsession_agents" ADD CONSTRAINT "subsession_agents_org_id_conversation_id_conversations_org_id_id_fk" FOREIGN KEY ("org_id","conversation_id") REFERENCES "public"."conversations"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subsession_agents" ADD CONSTRAINT "subsession_agents_org_id_agent_id_agents_org_id_id_fk" FOREIGN KEY ("org_id","agent_id") REFERENCES "public"."agents"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_session_layouts" ADD CONSTRAINT "user_session_layouts_org_id_user_id_users_org_id_id_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."users"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_session_layouts" ADD CONSTRAINT "user_session_layouts_org_id_channel_id_channels_org_id_id_fk" FOREIGN KEY ("org_id","channel_id") REFERENCES "public"."channels"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_sidebar_layouts" ADD CONSTRAINT "user_sidebar_layouts_org_id_user_id_users_org_id_id_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."users"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_org_id_workspaces_org_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."workspaces"("org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_userId_idx" ON "account" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_sessions_conversation_agent_thread" ON "agent_sessions" USING btree ("org_id","conversation_id","agent_id","thread_root_id");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_sessions_conversation_session" ON "agent_sessions" USING btree ("org_id","conversation_id","agent_id") WHERE thread_root_id IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "agents_ws_handle" ON "agents" USING btree ("org_id","handle");--> statement-breakpoint
CREATE UNIQUE INDEX "agents_openclaw_gateway_agent" ON "agents" USING btree ("org_id","gateway_id","provider_agent_id") WHERE provider = 'openclaw';--> statement-breakpoint
CREATE UNIQUE INDEX "agents_runner_ws_agent" ON "agents" USING btree ("org_id","provider","provider_agent_id") WHERE provider = 'runner';--> statement-breakpoint
CREATE UNIQUE INDEX "approvals_connection_provider" ON "approvals" USING btree ("org_id","connection_id","provider_approval_id");--> statement-breakpoint
CREATE INDEX "approvals_channel_status" ON "approvals" USING btree ("org_id","channel_id","status");--> statement-breakpoint
CREATE INDEX "approvals_run" ON "approvals" USING btree ("org_id","run_id");--> statement-breakpoint
CREATE INDEX "attachments_message" ON "attachments" USING btree ("org_id","message_id");--> statement-breakpoint
CREATE INDEX "attachments_sha256" ON "attachments" USING btree ("org_id","sha256");--> statement-breakpoint
CREATE INDEX "attachments_unbound" ON "attachments" USING btree ("org_id","message_id","created_at");--> statement-breakpoint
CREATE INDEX "attachments_channel_message" ON "attachments" USING btree ("org_id","channel_id","message_id");--> statement-breakpoint
CREATE UNIQUE INDEX "automations_ws_name" ON "automations" USING btree ("org_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "automations_token_hash" ON "automations" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "automations_due" ON "automations" USING btree ("org_id","enabled","kind","next_run_at");--> statement-breakpoint
CREATE UNIQUE INDEX "bridge_tokens_hash" ON "bridge_tokens" USING btree ("hash");--> statement-breakpoint
CREATE INDEX "bridge_tokens_ws_created" ON "bridge_tokens" USING btree ("org_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "channel_members_unique" ON "channel_members" USING btree ("org_id","channel_id","member_type","member_id");--> statement-breakpoint
CREATE UNIQUE INDEX "channels_dm_pair" ON "channels" USING btree ("org_id","dm_owner_id","dm_agent_id") WHERE kind = 'dm';--> statement-breakpoint
CREATE UNIQUE INDEX "channels_direct_key" ON "channels" USING btree ("org_id","direct_key") WHERE kind = 'direct';--> statement-breakpoint
CREATE INDEX "component_interactions_message" ON "component_interactions" USING btree ("org_id","message_id");--> statement-breakpoint
CREATE INDEX "conversations_channel_open_recent" ON "conversations" USING btree ("org_id","channel_id","closed_at","last_message_at");--> statement-breakpoint
CREATE INDEX "conversations_parent" ON "conversations" USING btree ("org_id","parent_conversation_id");--> statement-breakpoint
CREATE INDEX "delegation_members_run" ON "delegation_members" USING btree ("org_id","run_id");--> statement-breakpoint
CREATE INDEX "delegation_members_subsession" ON "delegation_members" USING btree ("org_id","subsession_id");--> statement-breakpoint
CREATE INDEX "delegations_conversation_status" ON "delegations" USING btree ("org_id","conversation_id","status");--> statement-breakpoint
CREATE INDEX "delegations_delegator_run" ON "delegations" USING btree ("org_id","delegator_run_id");--> statement-breakpoint
CREATE INDEX "delegations_wake_run" ON "delegations" USING btree ("org_id","wake_run_id");--> statement-breakpoint
CREATE UNIQUE INDEX "gateways_ws_name" ON "gateways" USING btree ("org_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "invites_token_hash" ON "invites" USING btree ("token_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "memberships_ws_user" ON "memberships" USING btree ("org_id","user_id");--> statement-breakpoint
CREATE INDEX "message_reactions_message" ON "message_reactions" USING btree ("org_id","message_id");--> statement-breakpoint
CREATE INDEX "message_reactions_created" ON "message_reactions" USING btree ("org_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "messages_channel_seq" ON "messages" USING btree ("org_id","channel_id","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "messages_author_client_msg" ON "messages" USING btree ("org_id","author_id","client_msg_id");--> statement-breakpoint
CREATE UNIQUE INDEX "messages_external_id" ON "messages" USING btree ("org_id","external_id");--> statement-breakpoint
CREATE INDEX "messages_run" ON "messages" USING btree ("org_id","run_id");--> statement-breakpoint
CREATE INDEX "messages_channel_thread_seq" ON "messages" USING btree ("org_id","channel_id","thread_root_id","seq");--> statement-breakpoint
CREATE INDEX "messages_conversation_thread_seq" ON "messages" USING btree ("org_id","conversation_id","thread_root_id","seq");--> statement-breakpoint
CREATE INDEX "messages_conversation_channel_seq" ON "messages" USING btree ("org_id","conversation_id","seq") WHERE thread_root_id IS NULL OR also_in_channel = 1;--> statement-breakpoint
CREATE INDEX "ops_events_ws_last" ON "ops_events" USING btree ("org_id","last_at");--> statement-breakpoint
CREATE INDEX "ops_events_open" ON "ops_events" USING btree ("org_id","kind","key","acked_at");--> statement-breakpoint
CREATE UNIQUE INDEX "personal_tokens_hash" ON "personal_tokens" USING btree ("hash");--> statement-breakpoint
CREATE INDEX "personal_tokens_user_created" ON "personal_tokens" USING btree ("org_id","user_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "push_devices_token" ON "push_devices" USING btree ("token");--> statement-breakpoint
CREATE INDEX "push_devices_user" ON "push_devices" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "push_devices_session" ON "push_devices" USING btree ("session_id");--> statement-breakpoint
CREATE UNIQUE INDEX "push_subscriptions_endpoint" ON "push_subscriptions" USING btree ("endpoint");--> statement-breakpoint
CREATE INDEX "push_subscriptions_session" ON "push_subscriptions" USING btree ("session_id");--> statement-breakpoint
CREATE UNIQUE INDEX "run_events_run_seq" ON "run_events" USING btree ("org_id","run_id","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "runner_projects_runner_root_path" ON "runner_projects" USING btree ("org_id","runner_token_id","root_id","rel_path") WHERE archived_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "runner_tokens_hash" ON "runner_tokens" USING btree ("hash");--> statement-breakpoint
CREATE INDEX "runner_tokens_ws_created" ON "runner_tokens" USING btree ("org_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "runs_connection_provider_run" ON "runs" USING btree ("org_id","connection_id","provider_run_id");--> statement-breakpoint
CREATE INDEX "runs_channel_created" ON "runs" USING btree ("org_id","channel_id","created_at");--> statement-breakpoint
CREATE INDEX "runs_conversation_created" ON "runs" USING btree ("org_id","conversation_id","created_at");--> statement-breakpoint
CREATE INDEX "runs_root" ON "runs" USING btree ("org_id","root_message_id");--> statement-breakpoint
CREATE INDEX "runs_trigger" ON "runs" USING btree ("org_id","trigger_message_id");--> statement-breakpoint
CREATE INDEX "runs_session_status" ON "runs" USING btree ("org_id","session_key","status");--> statement-breakpoint
CREATE INDEX "runs_connection_session_status" ON "runs" USING btree ("org_id","connection_id","session_key","status");--> statement-breakpoint
CREATE INDEX "session_userId_idx" ON "session" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "users_ws_handle" ON "users" USING btree ("org_id","handle");--> statement-breakpoint
CREATE UNIQUE INDEX "users_ws_email" ON "users" USING btree ("org_id","email");--> statement-breakpoint
CREATE INDEX "verification_identifier_idx" ON "verification" USING btree ("identifier");