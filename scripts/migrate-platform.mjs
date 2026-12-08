import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import postgres from "postgres";

const databaseUrl = process.env.DATABASE_URL;
const migrations = [
  "../db/migrations/20260819_stripe_billing.sql",
  "../db/migrations/20260819_platform_foundation.sql",
  "../db/migrations/20260825_membership_foundations_circle_gate.sql",
  "../db/migrations/20260826_membership_blocks.sql",
  "../db/migrations/20260826_membership_blocks_hardening.sql",
  "../db/migrations/20260819_communications.sql",
  "../db/migrations/20260821_byob_registration.sql",
  "../db/migrations/20260821_byob_registration_v2.sql",
  "../db/migrations/20260821_byob_registration_v3.sql",
  "../db/migrations/20260826_membership_operating_spine_01_person_identity.sql",
  "../db/migrations/20260826_membership_operating_spine_02_lifecycle_agreements.sql",
  "../db/migrations/20260826_membership_operating_spine_03_community_experiences.sql",
  "../db/migrations/20260826_membership_operating_spine_04_foundations_automation.sql",
  "../db/migrations/20260826_membership_operating_spine_05_content_operations.sql",
  "../db/migrations/20260828_first_coin_artifact_template.sql",
  "../db/migrations/20260828_operator_experience_management.sql",
  "../db/migrations/20260828_circle_shaper_resources.sql",
  "../db/migrations/20260828_operator_academy.sql",
  "../db/migrations/20260828_operator_artifact_fulfillment.sql",
  "../db/migrations/20260828_operator_artifact_hardening.sql",
  "../db/migrations/20260828_operator_notification_hardening.sql",
  "../db/migrations/20260829_operator_google_calendar_sync.sql",
  "../db/migrations/20260829_operator_google_calendar_sync_hardening.sql",
  "../db/migrations/20260829_operator_google_calendar_meet_url_constraint.sql",
  "../db/migrations/20260829_operator_access_management.sql",
  "../db/migrations/20260903183622_support_ticketing.sql",
  "../db/migrations/20260903225243_member_phone_e164_constraint.sql",
  "../db/migrations/20260904225258_calendar_durable_reconciliation.sql",
  "../db/migrations/20260908234300_circle_retirement.sql",
  "../db/migrations/20260914181653_operator_complimentary_membership.sql",
  "../db/migrations/20260914221302_community_event_operations.sql",
  "../db/migrations/20260914221725_academy_unused_draft_retirement.sql",
  "../db/migrations/20260915161147_byob_03_registration.sql",
  "../db/migrations/20260915174319_circle_shaper_admin_eligibility.sql",
  "../db/migrations/20260916230000_member_journal.sql",
  "../db/migrations/20260914225359_membership_waitlist.sql",
  "../db/migrations/20260917200000_public_member_cards.sql",
  "../db/migrations/20260919210000_member_profile_card_sync.sql",
  "../db/migrations/20260919211000_member_referrals.sql",
  "../db/migrations/20260920200000_member_tags.sql",
  "../db/migrations/20260920210000_member_numbers.sql",
  "../db/migrations/20260921210000_member_deletion.sql",
  "../db/migrations/20260921220000_member_deletion_closure.sql",
  "../db/migrations/20260922200000_member_invitation_expiry.sql",
  "../db/migrations/20260923000000_personal_member_invitations.sql",
  "../db/migrations/20260924000000_personal_invitation_admission.sql",
  "../db/migrations/20260925000000_complimentary_member_invitations.sql",
  "../db/migrations/20260926000000_member_number_zero.sql",
  "../db/migrations/20260927000000_timeline_entry_month.sql",
  "../db/migrations/20260928000000_unified_member_journal.sql",
  "../db/migrations/20260928010000_member_journal_visibility.sql",
  "../db/migrations/20260928020000_member_waitlist_joined_at.sql",
  "../db/migrations/20260929000000_member_badges.sql",
  "../db/migrations/20260929010000_early_cohort_badges.sql",
  "../db/migrations/20260929000000_public_member_signup.sql",
  "../db/migrations/20260929001000_membership_checkout_plans.sql",
  "../db/migrations/20260929002000_ruined_direct_invitations.sql",
  "../db/migrations/20260929003000_membership_renewal_notices.sql",
  "../db/migrations/20260929004000_stripe_subscription_cancel_at.sql",
  "../db/migrations/20260929005000_membership_commitments.sql",
  "../db/migrations/20260929006000_membership_commercial_eligibility.sql",
  "../db/migrations/20260929007000_membership_checkout_commercial_consent.sql",
  "../db/migrations/20260929008000_membership_cancellation_quotes.sql",
  "../db/migrations/20260929009000_membership_commercial_renewal_notices.sql",
  "../db/migrations/20260930100000_supporter_service.sql",
  "../db/migrations/20260930101000_circle_placement.sql",
  "../db/migrations/20260930102000_circle_reveal.sql",
  "../db/migrations/20260930103000_leadership_terminology.sql",
  "../db/migrations/20260930110000_member_payment_methods.sql",
  "../db/migrations/20260930111000_supporter_shared_billing.sql",
  "../db/migrations/20260930112000_member_badge_acknowledgements.sql",
  "../db/migrations/20260930113000_couple_circle_placement.sql",
  "../db/migrations/20260930130000_direct_signup_confirmation.sql",
  "../db/migrations/20260930140000_member_registration_access.sql",
  "../db/migrations/20260930200000_registration_eligibility.sql",
  "../db/migrations/20260930210000_registration_couples.sql",
  "../db/migrations/20260930220000_registration_legal_acknowledgment.sql",
  "../db/migrations/20261001120000_public_timeline_posts.sql",
  "../db/migrations/20261001130000_administrator_leadership_access.sql",
  "../db/migrations/20261002140000_registration_founding_pricing.sql",
  "../db/migrations/20261002150000_payment_setup_consent_v2.sql",
  "../db/migrations/20261005170000_operator_sops.sql",
  "../db/migrations/20261005190000_membership_first_charge.sql",
  "../db/migrations/20261005190000_registration_operator_work.sql",
  "../db/migrations/20261005210000_membership_cohort_prepayment.sql",
  "../db/migrations/20261005191000_operator_work_queue_digest.sql",
  "../db/migrations/20261005210000_personal_invitation_phone.sql",
  "../db/migrations/20261005213000_personal_invitation_no_expiry.sql",
  "../db/migrations/20261006220000_registration_initial_payment.sql",
  "../db/migrations/20261006223000_registration_paid_capacity.sql",
  "../db/migrations/20261007010000_membership_quote_before_agreement.sql",
  "../db/migrations/20261007013000_stripe_checkout_native_consent.sql",
  "../db/migrations/20261007110000_member_payment_evidence.sql",
  "../db/migrations/20261007111000_legacy_registration_checkout.sql",
  "../db/migrations/20261008100000_registration_checkpoint_work.sql",
  "../db/migrations/20261008180000_operator_event_meet_links.sql",
  "../db/migrations/20261008200000_foundations_timeline_meaning.sql",
  "../db/migrations/20261008180000_admin_email.sql",
  "../db/migrations/20261008200000_resend_email_frontend.sql",
  "../db/migrations/20261008210000_admin_email_images.sql",
  "../db/migrations/20261008210000_member_sms_phone_consent.sql",
  "../db/migrations/20261008220000_member_sms_transport.sql",
  "../db/migrations/20261008230000_member_sms_automation.sql",
  "../db/migrations/20261012160000_foundations_schedule_v2.sql",
  "../db/migrations/20261012185853_member_profile_identity.sql",
  "../db/migrations/20261012200000_foundations_schedule_v3.sql",
  "../db/migrations/20261012211658_circle_size_work.sql",
  "../db/migrations/20261012230000_member_email_cadence.sql",
  "../db/migrations/20261012233000_member_email_sequences.sql",
  "../db/migrations/20261013200000_admin_email_groups.sql",
  "../db/migrations/20261013210000_admin_email_group_campaigns.sql",
  "../db/migrations/20261015120000_circle_early_reveal.sql",
  "../db/migrations/20261015230000_member_badge_collection.sql",
  "../db/migrations/20261021190000_cade_registration_followup.sql",
  "../db/migrations/20261021191000_cade_communications_work.sql",
  "../db/migrations/20261021192000_member_lifecycle_emails.sql",
  "../db/migrations/20261021193000_member_communication_template_overrides.sql",
  "../db/migrations/20261021194000_member_registration_anniversary_badge.sql",
  "../db/migrations/20261022120000_operator_payment_method_setup.sql",
  "../db/migrations/20261022140000_operator_membership_checkout.sql",
  "../db/migrations/20261024183000_prepaid_provider_payment_ids.sql",
  "../db/migrations/20261026210000_foundations_first_call_badge.sql",
  "../db/migrations/20261026211000_member_welcome_state.sql",
  "../db/migrations/20261029160000_foundations_timeline_reflections.sql",
  "../db/migrations/20261030120000_public_timeline_reflections.sql",
  "../db/migrations/20261102120000_operator_saved_membership_payment.sql",
  "../db/migrations/20261102160000_operator_task_dismissal.sql",
  "../db/migrations/20261102201731_member_sms_body_snapshot.sql",
  "../db/migrations/20261102231559_member_sms_one_off_reviews.sql",
  "../db/migrations/20261103021417_member_paid_profile_release.sql",
  "../db/migrations/20261104162521_member_sms_templates.sql",
  "../db/migrations/20261104180000_member_practice.sql",
  "../db/migrations/20261104190000_member_practice_release_emails.sql",
  "../db/migrations/20261104190000_paid_foundations_cohort_rollover.sql",
  "../db/migrations/20261104190000_complimentary_foundations_cohorts.sql",
  "../db/migrations/20261104202219_automatic_complimentary_profile_release.sql",
  "../db/migrations/20261104202223_retire_onboarding_follow_up.sql",
  "../db/migrations/20261104210000_member_directory_archives.sql",
  "../db/migrations/20261105090000_member_journal_drafts.sql",
  "../db/migrations/20261105235000_active_complimentary_foundations_exception.sql",
  "../db/migrations/20261106010000_complimentary_registration_onboarding.sql",
  "../db/migrations/20261106010000_practice_public_timeline.sql",
  "../db/migrations/20261106200000_private_member_library.sql",
  "../db/migrations/20261107010000_member_notification_announcements.sql",
  "../db/migrations/20261116174702_timeline_remove_present_impact_requirement.sql",
  "../db/migrations/20261117190000_foundations_schedule_v4.sql",
  "../db/migrations/20261130233000_manual_foundations_badges.sql",
  "../db/migrations/20261202190000_calendar_invitation_windows.sql",
  "../db/migrations/20261202200000_foundations_graduation_attestations.sql",
  "../db/migrations/20261202210000_graduation_circle_workflow.sql",
  "../db/migrations/20261202211000_circle_affiliations_and_retention.sql",
  "../db/migrations/20261202212000_circle_partner_scope.sql",
  "../db/migrations/20261208230113_original_founder_supporter_eligibility.sql",
];

function migrationBody(migration, migrationName) {
  const transactionEnvelope = /^\s*begin\s*;\s*([\s\S]*?)\s*commit\s*;\s*$/i.exec(
    migration,
  );

  if (!transactionEnvelope) {
    throw new Error(
      `${migrationName} must contain exactly one top-level BEGIN/COMMIT envelope.`,
    );
  }

  return transactionEnvelope[1];
}

function migrationChecksum(migration) {
  return createHash("sha256").update(migration, "utf8").digest("hex");
}

if (!databaseUrl) {
  console.error("DATABASE_URL is required to run the platform migrations.");
  process.exitCode = 1;
} else {
  const sql = postgres(databaseUrl, {
    connect_timeout: 10,
    idle_timeout: 5,
    max: 1,
    prepare: false,
  });

  try {
    await sql.begin(async (transaction) => {
      await transaction.unsafe("set local lock_timeout = '10s'");
      await transaction`
        select pg_advisory_xact_lock(hashtext('ruined-platform-migration-runner'))
      `;
      await transaction.unsafe(`
        create schema if not exists private;
        revoke all on schema private from public, anon, authenticated;
        grant usage on schema private to authenticated;

        create table if not exists private.ruined_platform_migrations (
          migration_name text primary key,
          sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
          applied_at timestamptz not null default statement_timestamp(),
          execution_ms bigint not null check (execution_ms >= 0)
        );

        revoke all on private.ruined_platform_migrations
          from public, anon, authenticated;
      `);
    });

    for (const relativePath of migrations) {
      const migration = await readFile(new URL(relativePath, import.meta.url), "utf8");
      const migrationName = relativePath.split("/").at(-1);
      if (!migrationName) throw new Error(`Invalid migration path: ${relativePath}`);

      const checksum = migrationChecksum(migration);
      const body = migrationBody(migration, migrationName);
      const applied = await sql.begin(async (transaction) => {
        await transaction.unsafe("set local lock_timeout = '10s'");
        await transaction`
          select pg_advisory_xact_lock(hashtext('ruined-platform-migration-runner'))
        `;

        const existingRows = await transaction`
          select sha256
          from private.ruined_platform_migrations
          where migration_name = ${migrationName}
          for update
        `;
        const existing = existingRows[0];

        if (existing) {
          if (existing.sha256 !== checksum) {
            throw new Error(
              `${migrationName} was already applied with a different checksum. ` +
                "Create a new migration instead of editing applied history.",
            );
          }

          return false;
        }

        const startedAt = performance.now();
        await transaction.unsafe(body);
        const executionMs = Math.max(0, Math.round(performance.now() - startedAt));

        await transaction`
          insert into private.ruined_platform_migrations (
            migration_name,
            sha256,
            execution_ms
          ) values (
            ${migrationName},
            ${checksum},
            ${executionMs}
          )
        `;

        return true;
      });

      console.log(`${applied ? "Applied" : "Skipped"} ${migrationName}.`);
    }
    console.log("Ruined platform migrations applied.");
  } finally {
    await sql.end({ timeout: 5 });
  }
}
