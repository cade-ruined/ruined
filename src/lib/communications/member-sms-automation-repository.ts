import "server-only";

import type { Sql, TransactionSql } from "postgres";
import { googleCommunicationLivemode, googleCommunicationUrlFromMetadata } from "@/lib/google/communications";
import { getStandingFounderInvitationEnrolledAt, memberEligibleForExperience,
  memberEligibleForExperienceWithoutStandingInvitation } from "@/lib/platform/experience-member-access";
import { acceptedMemberSmsConsentSql } from "@/lib/membership/member-sms-consent";
import { memberSmsFundedEligibilitySql } from "./member-sms-eligibility";
import { canonicalCallMeetUrl } from "@/lib/google/meet-url";
import type { MemberSmsReminder } from "./member-sms-model";
import { memberSmsCallReminderKey, type MemberSmsAutomationConfiguration } from "./member-sms-automation-model";
import { readMemberSmsTemplates } from "./member-sms-template-repository";

type Job = {
  id: string;
  memberId: string;
  kind: "call_reminder" | "opt_in_confirmation";
  reminderKey: string;
  expectedConsentId: string | null;
  eventId: string | null;
  startsAt: Date | string | null;
};

/** Materialize every currently due occurrence before batching, so ineligible rows cannot starve later members. */
export async function enqueueMemberSmsAutomation(sql: Sql, config: MemberSmsAutomationConfiguration): Promise<number> {
  if (!config.activatedAt) return 0;
  return await sql.begin(async tx => {
    await tx`set local lock_timeout = '3s'`;
    await tx`set local statement_timeout = '10s'`;
    await readMemberSmsTemplates(tx); // A partial configuration must fail closed.
    const inserted = await tx<Array<{ id: string }>>`
      with consent_candidates as (
        select member.id as member_id,member.person_id,${memberSmsFundedEligibilitySql(tx,tx`member.id`)} as funded_eligible,
          sms_decision.id as consent_id,sms_decision.accepted_at
        from ruined_members member
        join member_lifecycle lifecycle on lifecycle.member_id=member.id
        join person_private_profiles profile on profile.person_id=member.person_id
        join lateral (
          select * from member_consents decision where decision.member_id=member.id
            and decision.consent_type='communications'
            and decision.evidence->>'context'='member_communication_preferences_v1'
            and decision.evidence->>'purpose'='membership_updates' and decision.evidence->>'channel'='sms'
          order by decision.id desc limit 1
        ) sms_decision on true
        where member.deleted_at is null and lifecycle.account_state in ('provisional','invited','active')
          and profile.mobile_e164 ~ '^[+][1-9][0-9]{1,14}$'
          and ${acceptedMemberSmsConsentSql(tx,tx`profile.mobile_e164`)}
          and not exists(select 1 from private.member_sms_phone_suppressions stop where stop.phone_e164=profile.mobile_e164)
      ), occurrences as (
        select consent.member_id,'opt_in_confirmation'::text as kind,'consent:'||consent.consent_id::text as reminder_key,
          consent.consent_id,null::uuid as experience_id,null::timestamptz as starts_at,
          consent.accepted_at as due_at,consent.accepted_at+interval '10 minutes' as expires_at
        from consent_candidates consent join private.member_sms_templates template on template.id='opt_in_confirmation' and template.enabled
        where consent.accepted_at>=${config.activatedAt}::timestamptz
          and consent.accepted_at>=template.effective_at
          and consent.accepted_at>=statement_timestamp()-interval '10 minutes'
          and consent.accepted_at<=statement_timestamp()
        union all
        select consent.member_id,'call_reminder',
          'call:'||experience.id::text||':'||((extract(epoch from experience.starts_at)*1000)::bigint)::text
            ||case when template.id='day_before' then ':24h' else ':60m' end,
          consent.consent_id,experience.id,experience.starts_at,
          experience.starts_at-make_interval(mins=>template.notice_minutes),experience.starts_at-make_interval(mins=>template.notice_minutes-10)
        from consent_candidates consent cross join experiences experience
        left join private.member_email_cadence_event_bindings binding on binding.experience_id=experience.id
        join private.member_sms_templates template on template.enabled and
          (template.id='day_before' or template.id=case when binding.kind='foundations_01' then 'foundations_01' else 'call_reminder' end)
        where consent.funded_eligible
          and (binding.kind is distinct from 'foundations_01' or (experience.visibility='invite_only' and experience.registration_mode='internal'))
          and experience.kind in ('weekly_call','circle_meeting','academy_session','member_event','public_event')
          and experience.status='published' and experience.cancelled_at is null
          and experience.starts_at-make_interval(mins=>template.notice_minutes)>=${config.activatedAt}::timestamptz
          and experience.starts_at-make_interval(mins=>template.notice_minutes)>=template.effective_at
          and experience.starts_at>statement_timestamp()+make_interval(mins=>template.notice_minutes-10)
          and experience.starts_at<=statement_timestamp()+make_interval(mins=>template.notice_minutes)
          and exists(select 1 from integration_entity_links meeting where meeting.provider='google'
            and meeting.local_entity_type='experience' and meeting.local_entity_id=experience.id::text
            and meeting.external_entity_type='meet_space' and meeting.livemode=${googleCommunicationLivemode()})
      )
      insert into private.member_sms_automation_jobs(member_id,reminder_kind,reminder_key,expected_consent_id,
        experience_id,starts_at,due_at,expires_at)
      select member_id,kind,reminder_key,consent_id,experience_id,starts_at,due_at,expires_at from occurrences
      on conflict(member_id,reminder_kind,reminder_key) do nothing returning id`;
    return inserted.length;
  });
}

/** A claimed occurrence is never automatically retried, including a worker crash before its provider response. */
export async function claimMemberSmsAutomationJob(sql: Sql): Promise<Job | null> {
  return await sql.begin(async tx => {
    await tx`set local lock_timeout = '3s'`;
    await tx`set local statement_timeout = '10s'`;
    await tx`update private.member_sms_automation_jobs set status='finished',outcome='expired',updated_at=statement_timestamp()
      where status='queued' and expires_at<=statement_timestamp()`;
    const [job] = await tx<Job[]>`with candidate as (
      select id from private.member_sms_automation_jobs where status='queued'
        and due_at<=statement_timestamp() and expires_at>statement_timestamp()
      order by due_at,id for update skip locked limit 1
    ) update private.member_sms_automation_jobs job set status='processing',updated_at=statement_timestamp()
      from candidate where job.id=candidate.id
      returning job.id,job.member_id as "memberId",job.reminder_kind as kind,job.reminder_key as "reminderKey",
        job.expected_consent_id::text as "expectedConsentId",job.experience_id as "eventId",job.starts_at as "startsAt"`;
    return job ?? null;
  });
}

export async function memberSmsAutomationReminder(sql: Sql, job: Job): Promise<MemberSmsReminder | null> {
  if (job.kind === "opt_in_confirmation") {
    return job.expectedConsentId ? { memberId: job.memberId, kind: job.kind, reminderKey: job.reminderKey,
      expectedConsentId: job.expectedConsentId } : null;
  }
  if (!job.eventId || !job.startsAt) return null;
  const [event] = await sql<Array<{ title: string; timeZone: string; foundations01: boolean }>>`
    select title,timezone as "timeZone",coalesce(binding.kind='foundations_01' and visibility='invite_only'
      and registration_mode='internal',false) as "foundations01"
    from experiences left join private.member_email_cadence_event_bindings binding on binding.experience_id=experiences.id
    where experiences.id=${job.eventId}::uuid`;
  const meetings = event ? await sql<Array<{ metadata: unknown }>>`select metadata from integration_entity_links
    where provider='google' and local_entity_type='experience' and local_entity_id=${job.eventId}
      and external_entity_type='meet_space' and livemode=${googleCommunicationLivemode()}` : [];
  const meetingUrl = meetings.map(item=>canonicalCallMeetUrl(googleCommunicationUrlFromMetadata("meet",item.metadata))).find(Boolean) ?? undefined;
  if (!event || !meetingUrl) return null;
  return { memberId: job.memberId, kind: job.kind, reminderKey: job.reminderKey, expectedConsentId: job.expectedConsentId ?? undefined,
    callDetails: { eventId: job.eventId, startsAt: new Date(job.startsAt).toISOString(), title: event.title, timeZone: event.timeZone, foundations01: event.foundations01,
      ...(job.reminderKey.endsWith(":24h") ? { reminderStage: "day_before" as const } : {}), meetingUrl } };
}

export async function finishMemberSmsAutomationJob(sql: Sql, id: string, outcome: string): Promise<void> {
  await sql`update private.member_sms_automation_jobs set status='finished',outcome=${outcome},updated_at=statement_timestamp()
    where id=${id}::uuid and status='processing'`;
}

export async function memberSmsConfirmationAccepted(sql: Sql, input: MemberSmsReminder): Promise<boolean> {
  if (!input.expectedConsentId) return false;
  const [confirmation] = await sql`select id from private.member_sms_delivery_attempts
    where member_id=${input.memberId}::uuid and reminder_kind='opt_in_confirmation'
      and reminder_key=${`consent:${input.expectedConsentId}`} and consent_id=${input.expectedConsentId}::bigint
      and status='accepted' and (delivery_status is null or delivery_status not in ('failed','undelivered'))`;
  return Boolean(confirmation);
}

/** Run in the transport transaction at reservation and again immediately before its network call. */
export async function validateMemberSmsAutomationOccurrence(tx: TransactionSql, input: MemberSmsReminder,
  config: MemberSmsAutomationConfiguration): Promise<boolean> {
  if (!config.activatedAt) return false;
  const templates = await readMemberSmsTemplates(tx, true);
  const lazyConfirmation = input.kind === "opt_in_confirmation" && Boolean(input.callDetails);
  const confirmationTemplate = templates.find(item => item.id === "opt_in_confirmation")!;
  const sourceKind = lazyConfirmation ? "call_reminder" : input.kind;
  const sourceKey = lazyConfirmation ? memberSmsCallReminderKey(input.callDetails!.eventId, input.callDetails!.startsAt, input.callDetails!.reminderStage) : input.reminderKey;
  const [job] = await tx<Array<{ id: string; dueAt: string; expiresAt: string }>>`select id,
    to_char(due_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "dueAt",
    to_char(expires_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "expiresAt"
    from private.member_sms_automation_jobs where member_id=${input.memberId}::uuid
    and reminder_kind=${sourceKind} and reminder_key=${sourceKey} and status='processing'
    and expected_consent_id=${input.expectedConsentId ?? null}::bigint
    and due_at>=${config.activatedAt}::timestamptz and due_at<=statement_timestamp() and expires_at>statement_timestamp()
    and (${!lazyConfirmation} or due_at>=${confirmationTemplate.effectiveAt}::timestamptz)
    for share`;
  if (!job) return false;
  if (input.kind === "opt_in_confirmation" && !lazyConfirmation) {
    const template = confirmationTemplate;
    if (!template.enabled) return false;
    if (!input.expectedConsentId || input.reminderKey !== `consent:${input.expectedConsentId}`) return false;
    const [consent] = await tx`select id from member_consents where id=${input.expectedConsentId}::bigint
      and member_id=${input.memberId}::uuid and accepted_at>=${config.activatedAt}::timestamptz
      and accepted_at>=${template.effectiveAt}::timestamptz
      and accepted_at=${job.dueAt}::timestamptz and accepted_at+interval '10 minutes'=${job.expiresAt}::timestamptz
      and accepted_at>statement_timestamp()-interval '10 minutes' and accepted_at<=statement_timestamp() for share`;
    return Boolean(consent); // Exact current consent and account evidence are enforced by the transport gate.
  }
  if ((!lazyConfirmation && input.kind !== "call_reminder") || !input.callDetails
    || (lazyConfirmation ? input.reminderKey !== `consent:${input.expectedConsentId}`
      : input.reminderKey !== memberSmsCallReminderKey(input.callDetails.eventId, input.callDetails.startsAt, input.callDetails.reminderStage))) return false;
  if (!lazyConfirmation) {
    const [confirmation] = await tx`select id from private.member_sms_delivery_attempts
      where member_id=${input.memberId}::uuid and reminder_kind='opt_in_confirmation'
        and reminder_key=${`consent:${input.expectedConsentId}`} and consent_id=${input.expectedConsentId ?? null}::bigint
        and status='accepted' and (delivery_status is null or delivery_status not in ('failed','undelivered')) for share`;
    if (!confirmation) return false;
  }
  // The explicit event binding supplies timing; names never classify a call.
  const bindings = await tx<Array<{ kind: string; track: string }>>`select kind,track from private.member_email_cadence_event_bindings
    where experience_id=${input.callDetails.eventId}::uuid for share`;
  const foundations01 = bindings[0]?.kind === "foundations_01";
  const templateId = input.callDetails.reminderStage === "day_before" ? "day_before" : foundations01 ? "foundations_01" : "call_reminder";
  const template = templates.find(item => item.id === templateId)!;
  if (!template.enabled || template.noticeMinutes === null) return false;
  const noticeMinutes = template.noticeMinutes;
  const [event] = await tx<Array<{ id: string; visibility: string; circle_id: string | null; block_id: string | null;
    progression_level_slug: string | null; registration_mode: string }>>`
    select id,visibility,circle_id,block_id,progression_level_slug,registration_mode from experiences
    where id=${input.callDetails.eventId}::uuid and starts_at=${input.callDetails.startsAt}::timestamptz
      and title=${input.callDetails.title} and timezone=${input.callDetails.timeZone}
      and kind in ('weekly_call','circle_meeting','academy_session','member_event','public_event')
      and status='published' and cancelled_at is null
      and starts_at-make_interval(mins=>${noticeMinutes})=${job.dueAt}::timestamptz
      and starts_at-make_interval(mins=>${noticeMinutes}-10)=${job.expiresAt}::timestamptz
      and starts_at-make_interval(mins=>${noticeMinutes})>=${template.effectiveAt}::timestamptz
      and starts_at>statement_timestamp()+make_interval(mins=>${noticeMinutes}-10)
      and starts_at<=statement_timestamp()+make_interval(mins=>${noticeMinutes})
    for share`;
  if (!event || foundations01 !== Boolean(input.callDetails.foundations01)
    || (foundations01 && (event.visibility !== "invite_only" || event.registration_mode !== "internal"))) return false;
  // Hold the registration-access row, not just a computed boolean, until dispatch commits.
  const accessRows = await tx<Array<{ profile_activated_at: Date | null }>>`
    select profile_activated_at from member_registration_access where member_id=${input.memberId}::uuid for share`;
  if (accessRows.some(row => row.profile_activated_at === null)) return false;
  const [member] = await tx<Array<{ person_id: string }>>`select person_id from ruined_members
    where id=${input.memberId}::uuid and deleted_at is null for share`;
  if (!member) return false;
  const registrations = await tx<Array<{ status: string; source: string }>>`select status,source from experience_registrations
    where experience_id=${event.id}::uuid and person_id=${member.person_id}::uuid for share`;
  const registration = registrations[0];
  if (registration && registration.status !== "registered") return false;
  const founderTest = bindings[0]?.track === "founder_test";
  if (founderTest && (registration?.status !== "registered" || registration.source !== "ops")) return false;
  const needsRosterInvitation = (event.registration_mode !== "none" || ["invite_only", "public"].includes(event.visibility))
    && registration?.status !== "registered";
  if (needsRosterInvitation && (event.visibility === "public" || event.registration_mode === "external")) return false;
  const ordinaryAccess = !needsRosterInvitation && await memberEligibleForExperienceWithoutStandingInvitation(tx,event,input.memberId,true);
  if (!ordinaryAccess) {
    if (founderTest) return false;
    const enrolledAt = await getStandingFounderInvitationEnrolledAt(tx,input.memberId,true);
    if (!enrolledAt || new Date(enrolledAt).getTime()>new Date(job.dueAt).getTime()
      || !await memberEligibleForExperience(tx,event,input.memberId)) return false;
  }
  const meetings = await tx<Array<{ metadata: unknown }>>`select metadata from integration_entity_links
    where provider='google' and local_entity_type='experience' and local_entity_id=${event.id}
      and external_entity_type='meet_space' and livemode=${googleCommunicationLivemode()} for share`;
  return meetings.some(meeting => {
    const url = canonicalCallMeetUrl(googleCommunicationUrlFromMetadata("meet", meeting.metadata));
    return Boolean(url) && url === input.callDetails!.meetingUrl;
  });
}
