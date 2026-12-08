import "server-only";
import type { AgreementReceiptDelegation } from "./agreement-receipt";
import { getMemberCommunicationPreferences, saveMemberCommunicationPreferences } from "./member-communication-preferences";
import type { MemberCommunicationPreferencesInput } from "./member-communication-preferences-model";
import { recordRegistrationLegalAcknowledgment } from "./registration-legal";
import type { RegistrationLegalAcknowledgment } from "./registration-legal-model";
import { completeMemberRegistration } from "./registration-repository";
import { getMemberBadges } from "./badge-repository";

import type { MemberCardInput } from "./public-card-model";
import parsePhoneNumber from "libphonenumber-js/min";
import type postgres from "postgres";

import { getApplicationDatabase } from "@/lib/database/server";
import { FoundationsNotLaunchedError, isFoundationsLaunched, requireFoundationsAvailableToMember } from "@/lib/foundations/availability";
import {
  mergeUpcomingPublicMemberExperiences,
  publicEventDetailHref,
} from "@/lib/events/member-experiences";
import { getPublicCommunityEvents } from "@/lib/events/community-event-repository";
import {
  googleCommunicationLivemode,
  googleCommunicationUrlFromMetadata,
} from "@/lib/google/communications";
import { deriveMemberAccessPolicy, memberCan, memberCircleIsRevealed } from "@/lib/membership/access-policy";
import { shopifyArtifactProductFromSpecification } from "@/lib/membership/artifact-products";
import { safeMemberAvatarUrl } from "@/lib/membership/avatar-url";
import { supportedShippingCountry } from "@/lib/membership/phone";
import { isMemberTagConflict, MEMBER_TAG_UNAVAILABLE, MemberTagValidationError, normalizeMemberTag } from "@/lib/membership/member-tag";
import {
  markOpsExperienceCalendarPending,
  syncMemberExperienceCalendar,
} from "@/lib/platform/ops-calendar-repository";
import { markCalendarAudiencesPendingForMember } from "@/lib/platform/calendar-audience-invalidation";
import { getEligibleExplicitExperienceInvitationIds, memberEligibleForExperience, memberHasStandingFounderInvitation } from "@/lib/platform/experience-member-access";
import type {
  MemberAccountSnapshot,
  MemberArtifactsSnapshot,
  MemberCircleSnapshot,
  MemberExperienceSummary,
  MemberExperiencesSnapshot,
  MemberHomeSnapshot,
  MemberProfileHomeSnapshot,
  MemberIdentity,
  MemberLearningResourceDetail,
  MemberLearningResourceSummary,
  MemberLearningSnapshot,
  MemberOnboardingSnapshot,
  MemberProfileSnapshot,
  MemberRecordSummary,
  MemberDirectoryPreferences,
  MemberTimelineSnapshot,
  MemberUpdateItem,
  MemberUpdatesSnapshot,
  FoundationSummary,
  MembershipStandingState,
  PrivacySafePersonSummary,
} from "@/lib/membership/model";
import type {
  AccountState,
  BillingState,
  FoundationsState,
  ProgramState,
} from "@/lib/platform/model";

export class MembershipAccessDeniedError extends Error {
  constructor(message = "This identity does not have member access.") {
    super(message);
    this.name = "MembershipAccessDeniedError";
  }
}

export class MembershipInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MembershipInputError";
  }
}

export class MembershipConflictError extends Error {
  constructor(message: string, readonly code?: "member_tag_unavailable") {
    super(message);
    this.name = "MembershipConflictError";
  }
}

function cleanMemberTag(value: unknown): string | null {
  try { return normalizeMemberTag(value); }
  catch (error) {
    if (error instanceof MemberTagValidationError) throw new MembershipInputError(error.message);
    throw error;
  }
}

function rethrowMemberTagConflict(error: unknown): never {
  if (error && typeof error === "object" && "code" in error && error.code === "P4210") {
    throw new MembershipInputError("Your member tag is permanent and cannot be changed after creation.");
  }
  if (isMemberTagConflict(error)) throw new MembershipConflictError(MEMBER_TAG_UNAVAILABLE, "member_tag_unavailable");
  throw error;
}

type IdentityRow = {
  registration_held?: boolean;
  complimentary_funded: boolean;
  operator_funded: boolean;
  shared_billing_state?: BillingState | null;
  account_state: AccountState;
  administrative_onboarding_state: MemberIdentity["administrativeOnboardingState"];
  auth_user_id: string;
  billing_state: BillingState;
  cancellation_effective_at: Date | string | null;
  email: string;
  foundations_state: FoundationsState;
  circle_revealed?: boolean;
  member_id: string;
  person_id: string;
  program_state: ProgramState;
  standing_state: MembershipStandingState;
};

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function identityFromRow(row: IdentityRow): MemberIdentity {
  return {
    registrationHeld: row.registration_held === true,
    membershipFunding: row.operator_funded ? "operator" : row.complimentary_funded ? "complimentary" : row.shared_billing_state ? "couple" : "self",
    accountState: row.account_state,
    administrativeOnboardingState: row.administrative_onboarding_state,
    authUserId: row.auth_user_id,
    billingState: row.shared_billing_state ?? row.billing_state,
    cancellationEffectiveAt: toIso(row.cancellation_effective_at),
    email: row.email,
    foundationsState: row.foundations_state,
    circleRevealed: row.circle_revealed,
    memberId: row.member_id,
    personId: row.person_id,
    programState: row.program_state,
    standingState: row.standing_state,
  };
}

export async function getMemberIdentity(
  authUserId: string,
): Promise<MemberIdentity | null> {
  const sql = getApplicationDatabase();
  const rows = await sql<Array<IdentityRow>>`
    select
      platform_user.auth_user_id,
      member.id as member_id,
      member.person_id,
      coalesce(primary_email.email, member.email) as email,
      lifecycle.account_state,
      lifecycle.billing_state,
      private.ruined_member_has_operator_funding(member.id) as operator_funded,
      not private.ruined_member_profile_released(member.id) as registration_held,
      private.ruined_member_shared_billing_state(member.id) as shared_billing_state,
      private.ruined_member_has_complimentary_funding(member.id) as complimentary_funded,
      lifecycle.program_state,
      lifecycle.foundations_state,
      private.ruined_member_circle_is_revealed(member.id) as circle_revealed,
      lifecycle.administrative_onboarding_state,
      lifecycle.standing_state,
      lifecycle.cancellation_effective_at
    from platform_users platform_user
    join platform_role_grants member_grant
      on member_grant.auth_user_id = platform_user.auth_user_id
      and member_grant.role_slug = 'member'
      and member_grant.revoked_at is null
    join ruined_members member
      on member.person_id = platform_user.person_id
    join member_lifecycle lifecycle
      on lifecycle.member_id = member.id
    left join lateral (
      select email_address.email
      from person_email_addresses email_address
      where email_address.person_id = member.person_id
        and email_address.retired_at is null
      order by email_address.is_primary desc, email_address.created_at
      limit 1
    ) primary_email on true
    where platform_user.auth_user_id = ${authUserId}::uuid
      and platform_user.status = 'active'
      and member.person_id is not null
    limit 1
  `;
  return rows[0] ? identityFromRow(rows[0]) : null;
}

async function requireMemberIdentity(authUserId: string): Promise<MemberIdentity> {
  const identity = await getMemberIdentity(authUserId);
  if (!identity) throw new MembershipAccessDeniedError();
  return identity;
}

function requireMemberCapability(
  identity: MemberIdentity,
  capability: Parameters<typeof memberCan>[1],
) {
  const access = deriveMemberAccessPolicy(identity, identity.cancellationEffectiveAt);
  if (!memberCan(access, capability)) throw new MembershipAccessDeniedError();
  return access;
}

type OnboardingRow = {
  acceptance_id: string | null;
  accepted_at: Date | string | null;
  agreement_body: string | null;
  agreement_id: string | null;
  agreement_published_at: Date | string | null;
  agreement_title: string | null;
  agreement_version: number | null;
  apparel_sizing: Record<string, unknown> | null;
  avatar_storage_path: string | null;
  birth_date: Date | string | null;
  completed_at: Date | string | null;
  legal_name: string | null;
  mobile_e164: string | null;
  member_tag: string | null;
  preferred_name: string | null;
  receipt_id: string | null;
  shipping_address: Record<string, unknown> | null;
  state: MemberOnboardingSnapshot["state"] | null;
};

function hasRequiredAddress(value: Record<string, unknown> | null): boolean {
  if (!value) return false;
  return ["addressLine1", "city", "region", "postalCode", "countryCode"].every(
    (key) => typeof value[key] === "string" && value[key].trim().length > 0,
  );
}

function hasRequiredSizing(value: Record<string, unknown> | null): boolean {
  return Boolean(
    value && typeof value.top === "string" && value.top.trim().length > 0,
  );
}

function onboardingFieldsComplete(row: OnboardingRow): boolean {
  return Boolean(
    row.legal_name?.trim() &&
      (row.member_tag?.trim() || row.preferred_name?.trim()) &&
      row.mobile_e164?.trim() &&
      row.birth_date &&
      hasRequiredAddress(row.shipping_address) &&
      hasRequiredSizing(row.apparel_sizing),
  );
}

export async function getMemberOnboarding(
  authUserId: string,
): Promise<MemberOnboardingSnapshot | null> {
  const identity = await requireMemberIdentity(authUserId);
  requireMemberCapability(identity, "onboarding.read");
  const sql = getApplicationDatabase();
  const rows = await sql<Array<OnboardingRow>>`
    with current_agreement as (
      select agreement.*
      from membership_agreement_versions agreement
      where agreement.status = 'published'
        and agreement.agreement_key = 'ruined_membership'
        and (agreement.effective_at is null or agreement.effective_at <= statement_timestamp())
      order by agreement.effective_at desc nulls last, agreement.published_at desc
      limit 1
    )
    select
      onboarding.state,
      onboarding.completed_at,
      profile.member_tag,
      profile.preferred_name,
      profile.avatar_storage_path,
      private_profile.legal_name,
      private_profile.mobile_e164,
      private_profile.birth_date,
      private_profile.default_fulfillment_address as shipping_address,
      private_profile.apparel_sizing,
      agreement.title as agreement_title,
      agreement.id as agreement_id,
      agreement.version as agreement_version,
      agreement.body_text as agreement_body,
      agreement.published_at as agreement_published_at,
      acceptance.id as acceptance_id,
      acceptance.accepted_at,
      receipt.id as receipt_id
    from ruined_members member
    left join person_profiles profile on profile.person_id = member.person_id
    left join person_private_profiles private_profile on private_profile.person_id = member.person_id
    left join member_onboardings onboarding on onboarding.member_id = member.id
    left join current_agreement agreement on true
    left join lateral (
      select accepted.*
      from membership_agreement_acceptances accepted
      where accepted.member_id = member.id
        and accepted.agreement_version_id = agreement.id
      order by accepted.accepted_at desc, accepted.created_at desc
      limit 1
    ) acceptance on true
    left join membership_agreement_receipts receipt
      on receipt.acceptance_id = acceptance.id
    where member.id = ${identity.memberId}::uuid
    limit 1
  `;
  const row = rows[0];
  if (!row) return null;

  return {
    agreement: {
      acceptanceId: row.acceptance_id,
      acceptedAt: toIso(row.accepted_at),
      body: row.agreement_body,
      id: row.agreement_id,
      publishedAt: toIso(row.agreement_published_at),
      receiptId: row.receipt_id,
      title: row.agreement_title,
      version: row.agreement_version === null ? null : String(row.agreement_version),
    },
    completedAt: toIso(row.completed_at),
    communicationPreferences: await getMemberCommunicationPreferences(sql, identity.memberId, { email: identity.email, phone: row.mobile_e164 }),
    billingState: identity.billingState,
    membershipFunding: identity.membershipFunding,
    email: identity.email,
    profile: {
      apparelSizing: row.apparel_sizing,
      avatarUrl: safeMemberAvatarUrl(row.avatar_storage_path),
      birthDate: toIso(row.birth_date)?.slice(0, 10) ?? null,
      fulfillmentAddress: row.shipping_address,
      legalName: row.legal_name,
      mobile: row.mobile_e164,
      memberTag: row.member_tag ?? null,
      preferredName: row.preferred_name,
    },
    requiredFieldsComplete: onboardingFieldsComplete(row),
    state: row.state ?? identity.administrativeOnboardingState,
  };
}

export type MemberOnboardingProfileInput = {
  communicationPreferences?: MemberCommunicationPreferencesInput;
  legalAcknowledgment?: RegistrationLegalAcknowledgment;
  apparelTopSize: string;
  birthDate: string;
  legalName: string;
  mobile: string;
  memberTag: string;
  shippingAddress: {
    addressLine1: string;
    addressLine2: string | null;
    city: string;
    countryCode: string;
    postalCode: string;
    region: string;
  };
};

const E164 = /^\+[1-9][0-9]{1,14}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function cleanRequired(value: string, label: string, max: number): string {
  const clean = value.trim();
  if (!clean || clean.length > max) {
    throw new MembershipInputError(`${label} is required.`);
  }
  return clean;
}

function validateOnboardingProfile(input: MemberOnboardingProfileInput) {
  const legalName = cleanRequired(input.legalName, "Full name", 180);
  const memberTag = cleanMemberTag(input.memberTag);
  if (!memberTag) throw new MembershipInputError("Choose your member tag.");
  const mobile = input.mobile.trim();
  const parsedMobile = mobile.startsWith("+")
    ? parsePhoneNumber(mobile, { extract: false })
    : undefined;
  if (
    !E164.test(mobile) ||
    !parsedMobile?.isPossible() ||
    parsedMobile.ext ||
    parsedMobile.number !== mobile
  ) {
    throw new MembershipInputError("Use a complete mobile number with country code.");
  }
  if (!ISO_DATE.test(input.birthDate)) {
    throw new MembershipInputError("A valid birth date is required.");
  }
  const birthDate = new Date(`${input.birthDate}T00:00:00.000Z`);
  if (
    Number.isNaN(birthDate.getTime()) ||
    input.birthDate < "1900-01-01" ||
    birthDate > new Date() ||
    birthDate.toISOString().slice(0, 10) !== input.birthDate
  ) {
    throw new MembershipInputError("A valid birth date is required.");
  }

  const countryCode = supportedShippingCountry(input.shippingAddress.countryCode);
  if (!countryCode) {
    throw new MembershipInputError("Choose a recognized country.");
  }
  const shippingAddress = {
    addressLine1: cleanRequired(input.shippingAddress.addressLine1, "Address", 160),
    addressLine2: input.shippingAddress.addressLine2?.trim().slice(0, 160) || null,
    city: cleanRequired(input.shippingAddress.city, "City", 100),
    countryCode,
    postalCode: cleanRequired(input.shippingAddress.postalCode, "Postal code", 24),
    region: cleanRequired(input.shippingAddress.region, "State or region", 100),
  };
  const apparelTopSize = cleanRequired(input.apparelTopSize, "Apparel size", 40);

  return { apparelTopSize, birthDate: input.birthDate, legalName, mobile, memberTag, shippingAddress };
}

export async function saveMemberOnboardingProfile(
  authUserId: string,
  input: MemberOnboardingProfileInput,
): Promise<MemberOnboardingSnapshot> {
  const identity = await requireMemberIdentity(authUserId);
  requireMemberCapability(identity, "onboarding.write");
  const clean = validateOnboardingProfile(input);
  const sql = getApplicationDatabase();

  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext(${identity.memberId}), 41)`;
    await tx`select pg_advisory_xact_lock(hashtext(${identity.memberId}), 44)`;
    // The phone-change trigger appends consent through this member's FK. A
    // non-key lock keeps that KEY SHARE check compatible with profile writes.
    await tx`select id from ruined_members where id = ${identity.memberId}::uuid for no key update`;
    // Intake eligibility applies only while a new registration is held. Existing
    // members can still correct their historical details after profile release.
    if (identity.registrationHeld) {
      const [eligibility] = await tx<Array<{ error: string | null }>>`
        select private.ruined_registration_intake_eligibility_error(
          ${clean.birthDate}::date, ${clean.shippingAddress.countryCode}
        ) as error from member_registration_access
        where member_id=${identity.memberId}::uuid and profile_activated_at is null`;
      if (eligibility?.error) throw new MembershipInputError(eligibility.error);
    }
    const [existingProfile] = await tx<Array<{ member_tag: string | null; legal_name: string | null }>>`
      select profile.member_tag, private_profile.legal_name
      from person_profiles profile
      left join person_private_profiles private_profile on private_profile.person_id = profile.person_id
      where profile.person_id = ${identity.personId}::uuid for update of profile`;
    if (existingProfile?.member_tag && existingProfile.member_tag !== clean.memberTag) {
      throw new MembershipInputError("Your member tag is permanent and cannot be changed after creation.");
    }
    await recordRegistrationLegalAcknowledgment(tx, identity.memberId, authUserId, input.legalAcknowledgment);
    await saveMemberCommunicationPreferences(tx, { memberId: identity.memberId, personId: identity.personId,
      authUserId, email: identity.email, phone: clean.mobile }, input.communicationPreferences);
    await tx`
      insert into person_profiles (person_id, display_name, member_tag)
      values (${identity.personId}::uuid, ${clean.legalName.slice(0, 120)}, ${clean.memberTag})
      on conflict (person_id) do update
      set
        display_name = case
          when nullif(btrim(person_profiles.display_name), '') is null
            or (person_profiles.member_tag is not null and person_profiles.display_name = '@' || person_profiles.member_tag)
            or person_profiles.display_name = ${existingProfile?.legal_name?.trim().slice(0, 120) ?? null}
          then excluded.display_name else person_profiles.display_name end,
        member_tag = excluded.member_tag,
        updated_at = statement_timestamp()
    `;
    await tx`
      insert into person_private_profiles (
        person_id,
        legal_name,
        mobile_e164,
        birth_date,
        default_fulfillment_address,
        apparel_sizing
      ) values (
        ${identity.personId}::uuid,
        ${clean.legalName},
        ${clean.mobile},
        ${clean.birthDate}::date,
        ${tx.json(clean.shippingAddress)}::jsonb,
        ${tx.json({ top: clean.apparelTopSize })}::jsonb
      )
      on conflict (person_id) do update
      set
        legal_name = excluded.legal_name,
        mobile_e164 = excluded.mobile_e164,
        birth_date = excluded.birth_date,
        default_fulfillment_address = excluded.default_fulfillment_address,
        apparel_sizing = excluded.apparel_sizing,
        updated_at = statement_timestamp()
    `;
    await tx`
      insert into member_onboardings (
        member_id,
        state,
        form_version,
        requirements_snapshot,
        profile_completed_at,
        started_at
      ) values (
        ${identity.memberId}::uuid,
        'in_progress',
        'membership-entry-v1',
        ${tx.json({
          agreement: true,
          apparelSizing: true,
          birthDate: true,
          legalName: true,
          mobile: true,
          memberTag: true,
          shippingAddress: true,
        })}::jsonb,
        statement_timestamp(),
        statement_timestamp()
      )
      on conflict (member_id) do update
      set
        state = case
          when member_onboardings.state = 'completed' then 'completed'
          else 'in_progress'
        end,
        profile_completed_at = statement_timestamp(),
        started_at = coalesce(member_onboardings.started_at, statement_timestamp()),
        version = member_onboardings.version + 1,
        updated_at = statement_timestamp()
    `;
    await tx`
      update member_lifecycle
      set
        administrative_onboarding_state = case
          when administrative_onboarding_state = 'completed' then 'completed'
          else 'in_progress'
        end,
        version = version + 1,
        updated_at = statement_timestamp()
      where member_id = ${identity.memberId}::uuid
    `;
    await tx`
      insert into member_onboarding_events (
        member_id,
        event_type,
        field_name,
        actor_auth_user_id,
        evidence,
        dedupe_key
      ) values (
        ${identity.memberId}::uuid,
        'field_completed',
        'required_profile',
        ${authUserId}::uuid,
        '{"source":"member"}'::jsonb,
        ${`member-profile:${identity.memberId}:${crypto.randomUUID()}`}
      )
    `;
  }).catch(rethrowMemberTagConflict);

  await completeMemberRegistration(authUserId);
  const onboarding = await getMemberOnboarding(authUserId);
  if (!onboarding) throw new Error("Saved onboarding could not be reloaded.");
  return onboarding;
}

export type AcceptMembershipAgreementInput = {
  affirmativeAction: "checkbox_and_submit";
  ageConfirmed: true;
  agreementVersionId: string;
  evidence: {
    origin: string | null;
    userAgent: string | null;
  };
  minimumAge: number;
  signerName: string;
  attemptId: string;
};

export type MembershipAgreementAcceptanceResult = {
  acceptance: {
    acceptedAt: string;
    affirmativeAction: string;
    agreementKey: string;
    agreementVersion: number;
    id: string;
  };
  onboarding: MemberOnboardingSnapshot;
};

export async function acceptPublishedMembershipAgreement(
  authUserId: string,
  input: AcceptMembershipAgreementInput,
): Promise<MembershipAgreementAcceptanceResult> {
  if (!UUID.test(input.agreementVersionId)) {
    throw new MembershipInputError("The agreement version is not valid.");
  }
  if (!UUID.test(input.attemptId)) {
    throw new MembershipInputError("Start a new agreement attempt and try again.");
  }
  if (input.ageConfirmed !== true) {
    throw new MembershipInputError("Confirm the current minimum-age policy.");
  }
  if (input.affirmativeAction !== "checkbox_and_submit") {
    throw new MembershipInputError("An affirmative agreement action is required.");
  }
  if (!Number.isInteger(input.minimumAge) || input.minimumAge < 16 || input.minimumAge > 120) {
    throw new MembershipInputError("The minimum-age policy is not valid.");
  }
  const signerName = cleanRequired(input.signerName, "Full name", 180);
  const identity = await requireMemberIdentity(authUserId);
  // Paid agreement acceptance is a narrow onboarding action. It does not
  // release a registration hold or grant profile/community capabilities.
  requireMemberCapability(identity, identity.registrationHeld ? "onboarding.write" : "profile.write");
  if (identity.registrationHeld) {
    const { getPlatformConfiguration } = await import("@/lib/platform/config");
    if (!getPlatformConfiguration().stripeActivationReady) {
      throw new MembershipAccessDeniedError("Membership activation is not available yet.");
    }
  }
  const sql = getApplicationDatabase();

  const result = await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext(${identity.memberId}), 42)`;
    // Renewed agreement acceptance can touch an already-completed lifecycle.
    // Keep member before private profile/lifecycle, like other profile writers.
    await tx`select id from ruined_members where id = ${identity.memberId}::uuid for update`;
    if (identity.registrationHeld) {
      const [registration] = await tx<Array<{ ready: boolean }>>`
        select private.ruined_member_paid_activation_ready(${identity.memberId}::uuid) as ready`;
      if (!registration?.ready) throw new MembershipConflictError("Complete your registration before reviewing paid membership.");
    }
    const profileRows = await tx<Array<{ birth_date: Date | string | null; legal_name: string | null }>>`
      select private_profile.birth_date, private_profile.legal_name
      from person_private_profiles private_profile
      where private_profile.person_id = ${identity.personId}::uuid
      limit 1
      for update
    `;
    const profile = profileRows[0];
    if (!profile?.legal_name || profile.legal_name.trim() !== signerName) {
      throw new MembershipConflictError("The full name must match the name saved in your profile.");
    }
    if (!profile.birth_date) {
      throw new MembershipConflictError("Complete the member profile before accepting the agreement.");
    }

    const birthDate = toIso(profile.birth_date)?.slice(0, 10);
    if (!birthDate) {
      throw new MembershipConflictError("Complete the member profile before accepting the agreement.");
    }
    const ageRows = await tx<Array<{ eligible: boolean }>>`
      select ${birthDate}::date
        <= current_date - make_interval(years => ${input.minimumAge}) as eligible
    `;
    if (!ageRows[0]?.eligible) {
      throw new MembershipConflictError(
        `Membership currently requires an age of at least ${input.minimumAge}.`,
      );
    }

    const agreementRows = await tx<
      Array<{
        agreement_key: string;
        body_text: string;
        content_sha256: string;
        id: string;
        title: string;
        version: number;
      }>
    >`
      select id, agreement_key, version, title, body_text, content_sha256
      from membership_agreement_versions
      where id = ${input.agreementVersionId}::uuid
        and agreement_key = 'ruined_membership'
        and status = 'published'
        and (effective_at is null or effective_at <= statement_timestamp())
      limit 1
      for share
    `;
    const agreement = agreementRows[0];
    if (!agreement || (identity.registrationHeld &&
      `ruined_membership-v${agreement.version}` !== process.env.STRIPE_MEMBERSHIP_PAID_AGREEMENT_VERSION?.trim())) {
      throw new MembershipConflictError(
        "This agreement is no longer current. Reload the page before continuing.",
      );
    }

    const ageDedupeKey = `membership-age:${identity.memberId}:${agreement.id}:${input.attemptId}`;
    const ageRowsInserted = await tx<Array<{ id: number }>>`
      insert into member_consents (
        member_id,
        consent_type,
        policy_version,
        decision,
        accepted_at,
        source,
        actor_auth_user_id,
        evidence,
        dedupe_key
      ) values (
        ${identity.memberId}::uuid,
        'age_attestation',
        ${`minimum-age-${input.minimumAge}`},
        'accepted',
        statement_timestamp(),
        'member',
        ${authUserId}::uuid,
        ${tx.json({ minimumAge: input.minimumAge, source: "my_ruined" })}::jsonb,
        ${ageDedupeKey}
      )
      on conflict (dedupe_key) do nothing
      returning id
    `;
    const ageAttestationRows = ageRowsInserted.length
      ? ageRowsInserted
      : await tx<Array<{ id: number }>>`
          select id
          from member_consents
          where dedupe_key = ${ageDedupeKey}
            and member_id = ${identity.memberId}::uuid
            and consent_type = 'age_attestation'
            and decision = 'accepted'
          limit 1
        `;
    const ageAttestation = ageAttestationRows[0];
    if (!ageAttestation) throw new Error("The age attestation could not be recorded.");

    const acceptanceDedupeKey =
      `membership-agreement:${identity.memberId}:${agreement.id}:${input.attemptId}`;
    const acceptedRows = await tx<
      Array<{
        accepted_at: Date | string;
        agreement_key_snapshot: string;
        agreement_version_snapshot: number;
        id: string;
      }>
    >`
      insert into membership_agreement_acceptances (
        agreement_version_id,
        person_id,
        member_id,
        accepted_by_auth_user_id,
        age_attestation_id,
        signer_name_snapshot,
        signer_email_snapshot,
        affirmative_action,
        acceptance_context,
        accepted_at,
        agreement_key_snapshot,
        agreement_version_snapshot,
        agreement_title_snapshot,
        agreement_content_sha256,
        agreement_body_snapshot,
        acceptance_evidence,
        dedupe_key
      ) values (
        ${agreement.id}::uuid,
        ${identity.personId}::uuid,
        ${identity.memberId}::uuid,
        ${authUserId}::uuid,
        ${ageAttestation.id},
        ${signerName},
        ${identity.email},
        'checkbox_and_submit',
        'initial_membership',
        statement_timestamp(),
        ${agreement.agreement_key},
        ${agreement.version},
        ${agreement.title},
        ${agreement.content_sha256},
        ${agreement.body_text},
        ${tx.json({
          channel: "my_ruined",
          origin: input.evidence.origin,
          userAgent: input.evidence.userAgent?.slice(0, 500) ?? null,
        })}::jsonb,
        ${acceptanceDedupeKey}
      )
      on conflict (dedupe_key) do nothing
      returning id, accepted_at, agreement_key_snapshot, agreement_version_snapshot
    `;
    const acceptanceRows = acceptedRows.length
      ? acceptedRows
      : await tx<
          Array<{
            accepted_at: Date | string;
            agreement_key_snapshot: string;
            agreement_version_snapshot: number;
            id: string;
          }>
        >`
          select id, accepted_at, agreement_key_snapshot, agreement_version_snapshot
          from membership_agreement_acceptances
          where dedupe_key = ${acceptanceDedupeKey}
            and member_id = ${identity.memberId}::uuid
            and accepted_by_auth_user_id = ${authUserId}::uuid
          limit 1
        `;
    const acceptance = acceptanceRows[0];
    if (!acceptance) {
      throw new MembershipConflictError(
        "This agreement attempt belongs to a different member identity.",
      );
    }

    await tx`
      insert into member_onboardings (
        member_id,
        state,
        form_version,
        requirements_snapshot,
        agreement_completed_at,
        started_at
      ) values (
        ${identity.memberId}::uuid,
        'in_progress',
        'membership-entry-v1',
        ${tx.json({
          agreement: true,
          apparelSizing: true,
          birthDate: true,
          legalName: true,
          mobile: true,
          memberTag: true,
          shippingAddress: true,
        })}::jsonb,
        (select accepted_at from membership_agreement_acceptances where id = ${acceptance.id}::uuid),
        statement_timestamp()
      )
      on conflict (member_id) do update
      set
        state = case
          when member_onboardings.state = 'completed' then 'completed'
          else 'in_progress'
        end,
        agreement_completed_at = coalesce(
          member_onboardings.agreement_completed_at,
          excluded.agreement_completed_at
        ),
        started_at = coalesce(member_onboardings.started_at, statement_timestamp()),
        version = member_onboardings.version + 1,
        updated_at = statement_timestamp()
    `;
    await tx`
      update member_lifecycle
      set
        administrative_onboarding_state = case
          when administrative_onboarding_state = 'completed' then 'completed'
          else 'in_progress'
        end,
        version = version + 1,
        updated_at = statement_timestamp()
      where member_id = ${identity.memberId}::uuid
    `;

    return {
      acceptedAt: toIso(acceptance.accepted_at)!,
      affirmativeAction: "checkbox_and_submit",
      agreementKey: acceptance.agreement_key_snapshot,
      agreementVersion: acceptance.agreement_version_snapshot,
      id: acceptance.id,
    };
  });

  const onboarding = await getMemberOnboarding(authUserId);
  if (!onboarding) throw new Error("Agreement acceptance could not be reloaded.");
  return { acceptance: result, onboarding };
}

export async function completeMemberAdministrativeOnboarding(
  authUserId: string,
): Promise<MemberOnboardingSnapshot> {
  const identity = await requireMemberIdentity(authUserId);
  requireMemberCapability(identity, "profile.write");
  const sql = getApplicationDatabase();
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext(${identity.memberId}), 43)`;
    await tx`select private.ruined_lock_member_complimentary_funding(${identity.memberId}::uuid)`;
    // Billing activation and permanent number allocation lock member before lifecycle.
    await tx`select id from ruined_members where id = ${identity.memberId}::uuid for update`;
    const lifecycleRows = await tx<
      Array<{
        administrative_onboarding_state: MemberIdentity["administrativeOnboardingState"];
        program_state: ProgramState;
        standing_state: MembershipStandingState;
      }>
    >`
      select administrative_onboarding_state, program_state, standing_state
      from member_lifecycle
      where member_id = ${identity.memberId}::uuid
      limit 1
      for update
    `;
    const lifecycleBefore = lifecycleRows[0];
    if (!lifecycleBefore) throw new MembershipAccessDeniedError();
    const updated = await tx<Array<{ member_id: string }>>`
      update member_onboardings onboarding
      set
        state = 'completed',
        billing_confirmed_at = case when coalesce(private.ruined_member_shared_billing_state(onboarding.member_id), lifecycle.billing_state) = 'active'
          then coalesce(onboarding.billing_confirmed_at, statement_timestamp())
          else onboarding.billing_confirmed_at end,
        completed_at = coalesce(onboarding.completed_at, statement_timestamp()),
        completion_evidence = onboarding.completion_evidence || jsonb_build_object(
          'source', 'member_entry_reconciliation',
          'funding', case when private.ruined_member_has_operator_funding(onboarding.member_id)
            then 'operator' when private.ruined_member_has_complimentary_funding(onboarding.member_id)
            then 'complimentary' when private.ruined_member_has_couple_funding(onboarding.member_id)
            then 'couple' else 'self' end),
        version = onboarding.version + 1,
        updated_at = statement_timestamp()
      from member_lifecycle lifecycle
      where onboarding.member_id = ${identity.memberId}::uuid
        and lifecycle.member_id = onboarding.member_id
        and (coalesce(private.ruined_member_shared_billing_state(onboarding.member_id), lifecycle.billing_state) = 'active'
          or private.ruined_member_has_complimentary_funding(onboarding.member_id))
        and lifecycle.account_state = 'active'
        and onboarding.profile_completed_at is not null
        and onboarding.agreement_completed_at is not null
      returning onboarding.member_id
    `;
    if (!updated[0]) {
      throw new MembershipConflictError(
        "Complete your profile and agreement, then confirm payment or complimentary membership.",
      );
    }
    await tx`
      update member_lifecycle
      set
        administrative_onboarding_state = 'completed',
        program_state = case
          when program_state = 'prospect' then 'onboarding'
          else program_state
        end,
        standing_state = case
          when standing_state = 'pre_active' then 'active'
          else standing_state
        end,
        access_started_at = coalesce(access_started_at, statement_timestamp()),
        version = version + 1,
        updated_at = statement_timestamp()
      where member_id = ${identity.memberId}::uuid
    `;
    const historyRows = [
      lifecycleBefore.administrative_onboarding_state !== "completed"
        ? {
            dimension: "administrative_onboarding",
            next: "completed",
            previous: lifecycleBefore.administrative_onboarding_state,
          }
        : null,
      lifecycleBefore.program_state === "prospect"
        ? { dimension: "program", next: "onboarding", previous: "prospect" }
        : null,
      lifecycleBefore.standing_state === "pre_active"
        ? { dimension: "standing", next: "active", previous: "pre_active" }
        : null,
    ].filter((row): row is { dimension: string; next: string; previous: string } => Boolean(row));
    for (const history of historyRows) {
      await tx`
        insert into member_state_history (
          member_id,
          dimension,
          previous_state,
          next_state,
          reason_code,
          source,
          actor_auth_user_id,
          dedupe_key
        ) values (
          ${identity.memberId}::uuid,
          ${history.dimension},
          ${history.previous},
          ${history.next},
          'administrative_onboarding_completed',
          'member',
          ${authUserId}::uuid,
          ${`onboarding-complete:${identity.memberId}:${history.dimension}`}
        )
        on conflict (dedupe_key) do nothing
      `;
    }
    await tx`
      insert into member_onboarding_events (
        member_id,
        event_type,
        previous_state,
        next_state,
        actor_auth_user_id,
        evidence,
        dedupe_key
      ) values (
        ${identity.memberId}::uuid,
        'completed',
        'in_progress',
        'completed',
        ${authUserId}::uuid,
        '{"source":"member_entry_reconciliation"}'::jsonb,
        ${`member-onboarding-complete:${identity.memberId}`}
      )
      on conflict (dedupe_key) do nothing
    `;
    if (
      lifecycleBefore.administrative_onboarding_state !== "completed" ||
      lifecycleBefore.standing_state !== "active"
    ) {
      await markCalendarAudiencesPendingForMember(tx, {
        actorAuthUserId: authUserId,
        memberId: identity.memberId,
      });
    }
  });
  const onboarding = await getMemberOnboarding(authUserId);
  if (!onboarding) throw new Error("Completed onboarding could not be reloaded.");
  return onboarding;
}

export async function getMemberAccount(
  authUserId: string,
): Promise<MemberAccountSnapshot | null> {
  const identity = await requireMemberIdentity(authUserId);
  const access = requireMemberCapability(identity, "account.read");
  const rows = await getApplicationDatabase()<
    Array<{
      accepted_at: Date | string | null;
      agreement_title: string | null;
      agreement_version: number | null;
      receipt_id: string | null;
      cancel_at_period_end: boolean | null;
      cancel_at: Date | string | null;
      current_period_end: Date | string | null;
      stripe_status: string | null;
    }>
  >`
    select
      acceptance.accepted_at,
      acceptance.agreement_title_snapshot as agreement_title,
      acceptance.agreement_version_snapshot as agreement_version,
      receipt.id as receipt_id,
      subscription.cancel_at_period_end,
      subscription.cancel_at,
      subscription.current_period_end,
      subscription.stripe_status
    from ruined_members member
    left join lateral (
      select accepted.*
      from membership_agreement_acceptances accepted
      where accepted.member_id = member.id
        and accepted.person_id = member.person_id
      order by accepted.accepted_at desc, accepted.created_at desc
      limit 1
    ) acceptance on true
    left join membership_agreement_receipts receipt
      on receipt.acceptance_id = acceptance.id
    left join lateral (
      select cancel_at_period_end, cancel_at, current_period_end, stripe_status
      from stripe_subscriptions
      where member_id = member.id and stripe_customer_id = member.stripe_customer_id
      order by (stripe_status not in ('canceled', 'incomplete_expired')) desc, created_at desc
      limit 1
    ) subscription on true
    where member.id = ${identity.memberId}::uuid
      and member.person_id = ${identity.personId}::uuid
    limit 1
  `;
  const agreement = rows[0];
  return {
    access,
    agreement: {
      acceptedAt: toIso(agreement?.accepted_at),
      receiptId: agreement?.receipt_id ?? null,
      title: agreement?.agreement_title ?? null,
      version:
        agreement?.agreement_version === null || agreement?.agreement_version === undefined
          ? null
          : String(agreement.agreement_version),
    },
    billingState: identity.billingState,
    subscription: agreement?.stripe_status ? {
      cancelAtPeriodEnd: agreement.cancel_at_period_end === true,
      cancelAt: toIso(agreement.cancel_at),
      currentPeriodEnd: toIso(agreement.current_period_end),
      status: agreement.stripe_status,
    } : null,
    membershipFunding: identity.membershipFunding,
    email: identity.email,
    standingState: identity.standingState,
  };
}

export type AgreementReceiptDownload = {
  acceptance: {
    acceptedAt: string;
    affirmativeAction: string;
    agreementBody: string;
    agreementContentSha256: string;
    agreementKey: string;
    agreementTitle: string;
    agreementVersion: number;
    id: string;
    signerEmail: string;
    signerName: string;
    delegation?: AgreementReceiptDelegation | null;
  };
  receipt: {
    byteSize: number;
    contentSha256: string;
    deliveryMethod: "database_snapshot" | "storage";
    generatedAt: string;
    generatorVersion: string;
    id: string;
    mimeType: string;
    storageBucket: string | null;
    storagePath: string | null;
  };
};

export async function getAgreementReceiptDownload(
  authUserId: string,
): Promise<AgreementReceiptDownload | null> {
  const identity = await requireMemberIdentity(authUserId);
  requireMemberCapability(identity, "account.read");
  const sql = getApplicationDatabase();
  const rows = await sql<
    Array<{
      acceptance_id: string;
      accepted_at: Date | string;
      affirmative_action: string;
      agreement_body_snapshot: string;
      agreement_content_sha256: string;
      agreement_key_snapshot: string;
      agreement_title_snapshot: string;
      agreement_version_snapshot: number;
      byte_size: number | string;
      content_sha256: string;
      delivery_method: AgreementReceiptDownload["receipt"]["deliveryMethod"];
      generated_at: Date | string;
      generator_version: string;
      mime_type: string;
      receipt_id: string;
      signer_email_snapshot: string;
      signer_name_snapshot: string;
      storage_bucket: string | null;
      storage_path: string | null;
      operator_authorization_id: string | null;
      delegation: AgreementReceiptDelegation | null;
    }>
  >`
    select
      receipt.id as receipt_id,
      receipt.delivery_method,
      receipt.storage_bucket,
      receipt.storage_path,
      receipt.mime_type,
      receipt.byte_size,
      receipt.content_sha256,
      receipt.generator_version,
      receipt.generated_at,
      acceptance.id as acceptance_id,
      acceptance.accepted_at,
      acceptance.affirmative_action,
      acceptance.signer_name_snapshot,
      acceptance.signer_email_snapshot,
      acceptance.agreement_key_snapshot,
      acceptance.agreement_version_snapshot,
      acceptance.agreement_title_snapshot,
      acceptance.agreement_content_sha256,
      acceptance.agreement_body_snapshot,
      acceptance.operator_authorization_id,
      case when authority.id is not null then jsonb_build_object(
        'authorizationId',authority.id,'authorizedAt',authority.authorized_at,
        'memberName',authority.member_name_snapshot,'memberEmail',authority.member_email_snapshot,
        'authorityVersion',authority.authority_version,'authorityText',authority.authority_text
      ) end as delegation
    from membership_agreement_receipts receipt
    join membership_agreement_acceptances acceptance
      on acceptance.id = receipt.acceptance_id
    left join operator_membership_authorizations authority on authority.id=acceptance.operator_authorization_id
      and authority.member_id=acceptance.member_id and authority.person_id=acceptance.person_id
      and authority.actor_auth_user_id=acceptance.accepted_by_auth_user_id
    where acceptance.member_id = ${identity.memberId}::uuid
      and acceptance.person_id = ${identity.personId}::uuid
    order by receipt.generated_at desc
    limit 1
  `;
  const row = rows[0];
  if (!row) return null;
  if (row.operator_authorization_id && !row.delegation) throw new Error("Agreement authorization evidence is unavailable.");
  return {
    acceptance: {
      acceptedAt: toIso(row.accepted_at)!,
      affirmativeAction: row.affirmative_action,
      agreementBody: row.agreement_body_snapshot,
      agreementContentSha256: row.agreement_content_sha256,
      agreementKey: row.agreement_key_snapshot,
      agreementTitle: row.agreement_title_snapshot,
      agreementVersion: row.agreement_version_snapshot,
      id: row.acceptance_id,
      signerEmail: row.signer_email_snapshot,
      signerName: row.signer_name_snapshot,
      delegation: row.delegation ? { ...row.delegation, authorizedAt: toIso(row.delegation.authorizedAt)! } : null,
    },
    receipt: {
      byteSize: Number(row.byte_size),
      contentSha256: row.content_sha256,
      deliveryMethod: row.delivery_method,
      generatedAt: toIso(row.generated_at)!,
      generatorVersion: row.generator_version,
      id: row.receipt_id,
      mimeType: row.mime_type,
      storageBucket: row.storage_bucket,
      storagePath: row.storage_path,
    },
  };
}

type ProfileRow = {
  accessibility_notes: string | null;
  apparel_sizing: Record<string, unknown> | null;
  avatar_storage_path: string | null;
  avatar_visible: boolean | null;
  bio: string | null;
  bio_visible: boolean | null;
  birth_date: Date | string | null;
  building_now: string | null;
  building_visible: boolean | null;
  default_fulfillment_address: Record<string, unknown> | null;
  directory_status: MemberDirectoryPreferences["directoryStatus"] | null;
  display_name: string | null;
  email_scope: MemberDirectoryPreferences["emailScope"] | null;
  legal_name: string | null;
  city: string | null;
  state: string | null;
  location_label: string | null;
  location_visible: boolean | null;
  mobile_e164: string | null;
  phone_scope: MemberDirectoryPreferences["phoneScope"] | null;
  member_tag: string | null;
  preferred_name: string | null;
  preference_version: number | null;
  timezone: string | null;
  website_url: string | null;
};

async function profileRevision(row: ProfileRow): Promise<string> {
  // Include public and private edit state. Immediate photo uploads do not
  // invalidate a form that never submits the portrait storage path.
  const fields = [row.display_name, row.preferred_name, row.member_tag, row.timezone, row.city, row.state, row.location_label, row.bio,
    row.building_now, row.website_url, row.accessibility_notes, row.directory_status, row.avatar_visible,
    row.location_visible, row.bio_visible, row.building_visible, row.email_scope, row.phone_scope, row.preference_version,
    row.mobile_e164, row.birth_date ? toIso(row.birth_date)?.slice(0, 10) : null, row.default_fulfillment_address, row.apparel_sizing];
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(fields)));
  return Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, "0")).join("");
}

export async function getMemberProfile(
  authUserId: string,
  sql: ReturnType<typeof getApplicationDatabase> | postgres.TransactionSql = getApplicationDatabase(),
  knownIdentity?: MemberIdentity,
): Promise<MemberProfileSnapshot | null> {
  const identity = knownIdentity ?? await requireMemberIdentity(authUserId);
  const access = requireMemberCapability(identity, "profile.read");
  const rows = await sql<Array<ProfileRow>>`
    select
      profile.display_name,
      profile.member_tag,
      profile.preferred_name,
      profile.avatar_storage_path,
      profile.timezone,
      profile.city,
      profile.state,
      profile.location_label,
      profile.bio,
      profile.building_now,
      profile.website_url,
      private_profile.legal_name,
      private_profile.mobile_e164,
      private_profile.birth_date,
      private_profile.default_fulfillment_address,
      private_profile.apparel_sizing,
      private_profile.accessibility_notes,
      preference.directory_status,
      preference.avatar_visible,
      preference.location_visible,
      preference.bio_visible,
      preference.building_visible,
      preference.email_scope,
      preference.phone_scope,
      preference.version as preference_version
    from ruined_members member
    left join person_profiles profile on profile.person_id = member.person_id
    left join person_private_profiles private_profile on private_profile.person_id = member.person_id
    left join member_directory_preferences preference on preference.member_id = member.id
    where member.id = ${identity.memberId}::uuid
    limit 1
  `;
  const row = rows[0];
  if (!row) return null;
  const storedName = row.display_name?.trim();
  const fullName = (!storedName || storedName === `@${row.member_tag}`)
    ? row.legal_name?.trim() || row.preferred_name?.trim() || "Member"
    : storedName;
  const displayName = fullName;
  return {
    revision: await profileRevision(row),
    access,
    directory: {
      avatarUrl: safeMemberAvatarUrl(row.avatar_storage_path),
      bio: row.bio,
      buildingNow: row.building_now,
      displayName,
      fullName,
      city: row.city,
      state: row.state,
      location: row.location_label,
      memberTag: row.member_tag ?? null,
      preferredName: row.preferred_name,
      timezone: row.timezone,
      websiteUrl: row.website_url,
    },
    email: identity.email,
    foundationsState: identity.foundationsState,
    memberId: identity.memberId,
    preferences: {
      avatarVisible: row.avatar_visible ?? true,
      bioVisible: true,
      buildingVisible: row.building_visible ?? false,
      directoryStatus: "circle_visible",
      emailScope: row.email_scope ?? "none",
      locationVisible: row.location_visible ?? false,
      phoneScope: row.phone_scope ?? "none",
      version: row.preference_version ?? 1,
    },
    privateProfile: {
      accessibilityNotes: row.accessibility_notes,
      apparelSizing: row.apparel_sizing,
      birthDate: row.birth_date ? toIso(row.birth_date)?.slice(0, 10) ?? null : null,
      fulfillmentAddress: row.default_fulfillment_address,
      legalName: row.legal_name,
      mobile: row.mobile_e164,
    },
  };
}

export type MemberPrivateProfileInput = {
  mobile: string;
  birthDate: string;
  apparelTopSize: string;
  shippingAddress: {
    addressLine1: string;
    addressLine2: string;
    city: string;
    region: string;
    postalCode: string;
    countryCode: string;
  };
};

function validatePrivateProfile(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new MembershipInputError("Check your private membership details.");
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some(key => !["mobile", "birthDate", "apparelTopSize", "shippingAddress"].includes(key))) {
    throw new MembershipInputError("Check your private membership details.");
  }
  const text = (value: unknown, label: string, max: number) => {
    if (typeof value !== "string" || value.trim().length > max) throw new MembershipInputError(`${label} must be ${max} characters or fewer.`);
    return value.trim();
  };
  const mobile = text(input.mobile, "Phone", 16);
  const parsedMobile = mobile.startsWith("+") ? parsePhoneNumber(mobile, { extract: false }) : undefined;
  if (mobile && (!E164.test(mobile) || !parsedMobile?.isPossible() || parsedMobile.ext || parsedMobile.number !== mobile)) {
    throw new MembershipInputError("Use a complete mobile number with country code.");
  }
  const birthDate = text(input.birthDate, "Birth date", 10);
  if (birthDate) {
    const parsedDate = new Date(`${birthDate}T00:00:00.000Z`);
    if (!ISO_DATE.test(birthDate) || Number.isNaN(parsedDate.getTime()) || birthDate < "1900-01-01"
      || parsedDate > new Date() || parsedDate.toISOString().slice(0, 10) !== birthDate) {
      throw new MembershipInputError("Use a valid birth date between 1900 and today.");
    }
  }
  const apparelTopSize = text(input.apparelTopSize, "Shirt size", 40);
  if (!input.shippingAddress || typeof input.shippingAddress !== "object" || Array.isArray(input.shippingAddress)) {
    throw new MembershipInputError("Check your shipping address.");
  }
  const address = input.shippingAddress as Record<string, unknown>;
  const addressFields = ["addressLine1", "addressLine2", "city", "region", "postalCode", "countryCode"];
  if (Object.keys(address).some(key => !addressFields.includes(key))) throw new MembershipInputError("Check your shipping address.");
  const shippingAddress = {
    addressLine1: text(address.addressLine1, "Address", 160),
    addressLine2: text(address.addressLine2, "Address line 2", 160),
    city: text(address.city, "City", 100),
    region: text(address.region, "State or region", 100),
    postalCode: text(address.postalCode, "Postal code", 24),
    countryCode: text(address.countryCode, "Country", 2).toUpperCase(),
  };
  // A country selector may default to US while the member has no address.
  if (Object.entries(shippingAddress).some(([key, value]) => key !== "countryCode" && value)) {
    if (!shippingAddress.addressLine1 || !shippingAddress.city || !shippingAddress.region || !shippingAddress.postalCode
      || !supportedShippingCountry(shippingAddress.countryCode)) throw new MembershipInputError("Complete your shipping address, including its country.");
  } else shippingAddress.countryCode = "";
  return { mobile: mobile || null, birthDate: birthDate || null, apparelTopSize, shippingAddress };
}

function mergePrivateFields(existing: Record<string, unknown> | null, fields: Record<string, string>) {
  // Existing values come from JSONB, so nested legacy metadata is JSON-safe.
  const merged = { ...existing } as Record<string, postgres.JSONValue>;
  for (const [key, value] of Object.entries(fields)) {
    if (value) merged[key] = value;
    else delete merged[key];
  }
  return Object.keys(merged).length ? merged : null;
}

export type MemberProfileInput = {
  revision: string;
  privateProfile?: MemberPrivateProfileInput;
  websiteUrl?: string;
  card?: MemberCardInput;
  accessibilityNotes?: string;
  bio: string;
  buildingNow: string;
  directory: Pick<MemberDirectoryPreferences, "emailScope" | "phoneScope"> & Partial<Omit<MemberDirectoryPreferences, "version">>;
  fullName?: string;
  displayName?: string;
  city?: string;
  state?: string;
  location?: string;
  memberTag: string;
  timezone: string;
};

export async function saveMemberProfile(
  authUserId: string,
  input: MemberProfileInput,
): Promise<MemberProfileSnapshot> {
  const identity = await requireMemberIdentity(authUserId);
  requireMemberCapability(identity, "profile.write");
  const privateProfile = input.privateProfile === undefined ? undefined : validatePrivateProfile(input.privateProfile);
  const displayName = cleanRequired(input.fullName ?? input.displayName ?? "", "Full name", 120);
  const memberTag = cleanMemberTag(input.memberTag);
  const timezone = input.timezone.trim() || "America/Denver";
  try { new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(); }
  catch { throw new MembershipInputError("Choose a valid timezone."); }
  const city = input.city?.trim().slice(0, 100) || null;
  const state = input.state?.trim().slice(0, 100) || null;
  const location = input.city !== undefined || input.state !== undefined
    ? [city, state].filter(Boolean).join(", ").slice(0, 160) || null
    : input.location?.trim().slice(0, 160) || null;
  const bio = input.bio.trim().slice(0, 1200) || null;
  const buildingNow = input.buildingNow.trim().slice(0, 500) || null;
  const { normalizeCardWebsite } = await import("./public-card-model");
  const websiteUrl = input.websiteUrl === undefined ? undefined : normalizeCardWebsite(input.websiteUrl) || null;
  if (!/^[0-9a-f]{64}$/.test(input.revision)) throw new MembershipInputError("Reload your profile before saving.");
  const accessibilityNotes = input.accessibilityNotes === undefined ? undefined : input.accessibilityNotes.trim().slice(0, 2000) || null;
  if (!["none", "circle"].includes(input.directory.emailScope)) {
    throw new MembershipInputError("The email-sharing choice is not valid.");
  }
  if (!["none", "circle"].includes(input.directory.phoneScope)) {
    throw new MembershipInputError("The phone-sharing choice is not valid.");
  }
  const sql = getApplicationDatabase();
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext(${identity.memberId}), 41)`;
    await tx`select pg_advisory_xact_lock(hashtext(${identity.memberId}), 44)`;
    // Phone changes append a consent withdrawal through this member's FK.
    // Match onboarding's lock order and allow the trigger's KEY SHARE check.
    await tx`select id from ruined_members where id = ${identity.memberId}::uuid for no key update`;
    const profiles = await tx<Array<{ person_id: string; display_name: string | null; preferred_name: string | null }>>`
      select person_id, display_name, preferred_name from person_profiles where person_id = ${identity.personId}::uuid for update`;
    await tx`select person_id from person_private_profiles where person_id = ${identity.personId}::uuid for update`;
    await tx`select member_id from member_directory_preferences where member_id = ${identity.memberId}::uuid for update`;
    const current = await getMemberProfile(authUserId, tx, identity);
    if (current?.revision !== input.revision) throw new MembershipConflictError("Your profile changed in another tab. Reload before saving so those changes are not overwritten.");
    const legacyName = profiles[0]?.display_name?.trim() || profiles[0]?.preferred_name?.trim();
    if (!memberTag && (!legacyName || current.directory.memberTag)) {
      throw new MembershipInputError(current.directory.memberTag ? "Choose a member tag. Your existing tag cannot be cleared." : "Choose your member tag.");
    }
    if (current.directory.memberTag && memberTag !== current.directory.memberTag) {
      throw new MembershipInputError("Your member tag is permanent and cannot be changed after creation.");
    }
    await tx`
      insert into person_profiles (
        person_id,
        display_name,
        member_tag,
        timezone,
        location_label,
        city,
        state,
        bio,
        building_now,
        website_url
      ) values (
        ${identity.personId}::uuid,
        ${displayName},
        ${memberTag},
        ${timezone},
        ${location},
        ${input.city === undefined ? current.directory.city : city},
        ${input.state === undefined ? current.directory.state : state},
        ${bio},
        ${buildingNow},
        ${websiteUrl === undefined ? current.directory.websiteUrl : websiteUrl}
      )
      on conflict (person_id) do update
      set
        display_name = excluded.display_name,
        member_tag = excluded.member_tag,
        timezone = excluded.timezone,
        location_label = excluded.location_label,
        city = excluded.city,
        state = excluded.state,
        bio = excluded.bio,
        building_now = excluded.building_now,
        website_url = excluded.website_url,
        updated_at = statement_timestamp()
    `;
    if (privateProfile !== undefined) {
      const address = mergePrivateFields(current.privateProfile.fulfillmentAddress, privateProfile.shippingAddress);
      const sizing = mergePrivateFields(current.privateProfile.apparelSizing, { top: privateProfile.apparelTopSize });
      // The database retires prior SMS consent on an actual phone change. This
      // form never grants messaging consent or changes the account's sign-in.
      await tx`
        insert into person_private_profiles (person_id, mobile_e164, birth_date, default_fulfillment_address, apparel_sizing, accessibility_notes)
        values (${identity.personId}::uuid, ${privateProfile.mobile}, ${privateProfile.birthDate}::date,
          ${address === null ? null : tx.json(address)}::jsonb, ${sizing === null ? null : tx.json(sizing)}::jsonb, ${accessibilityNotes === undefined ? current.privateProfile.accessibilityNotes : accessibilityNotes})
        on conflict (person_id) do update set mobile_e164 = excluded.mobile_e164, birth_date = excluded.birth_date,
          default_fulfillment_address = excluded.default_fulfillment_address, apparel_sizing = excluded.apparel_sizing,
          accessibility_notes = excluded.accessibility_notes, updated_at = statement_timestamp()
      `;
    } else if (accessibilityNotes !== undefined) await tx`
      insert into person_private_profiles (person_id, accessibility_notes)
      values (${identity.personId}::uuid, ${accessibilityNotes})
      on conflict (person_id) do update
      set accessibility_notes = excluded.accessibility_notes,
          updated_at = statement_timestamp()
    `;
    const previousRows = await tx<
      Array<{
        avatar_visible: boolean;
        bio_visible: boolean;
        building_visible: boolean;
        directory_status: string;
        email_scope: string;
        location_visible: boolean;
        phone_scope: string;
        version: number;
      }>
    >`
      select *
      from member_directory_preferences
      where member_id = ${identity.memberId}::uuid
      for update
    `;
    const previous = previousRows[0] ?? {
      avatar_visible: true,
      bio_visible: false,
      building_visible: false,
      directory_status: "hidden",
      email_scope: "none",
      location_visible: false,
      phone_scope: "none",
      version: 0,
    };
    const directoryStatus = "circle_visible";
    const nextPreferences = {
      avatar_visible: (input.directory.avatarVisible ?? current.preferences.avatarVisible),
      bio_visible: true,
      building_visible: (input.directory.buildingVisible ?? current.preferences.buildingVisible),
      directory_status: directoryStatus,
      email_scope: input.directory.emailScope,
      location_visible: (input.directory.locationVisible ?? current.preferences.locationVisible),
      phone_scope: input.directory.phoneScope,
    };
    await tx`
      insert into member_directory_preferences (
        member_id,
        directory_status,
        avatar_visible,
        location_visible,
        bio_visible,
        building_visible,
        email_scope,
        phone_scope
      ) values (
        ${identity.memberId}::uuid,
        ${directoryStatus},
        ${(input.directory.avatarVisible ?? current.preferences.avatarVisible)},
        ${(input.directory.locationVisible ?? current.preferences.locationVisible)},
        ${true},
        ${(input.directory.buildingVisible ?? current.preferences.buildingVisible)},
        ${input.directory.emailScope},
        ${input.directory.phoneScope}
      )
      on conflict (member_id) do update
      set
        directory_status = excluded.directory_status,
        avatar_visible = excluded.avatar_visible,
        location_visible = excluded.location_visible,
        bio_visible = excluded.bio_visible,
        building_visible = excluded.building_visible,
        email_scope = excluded.email_scope,
        phone_scope = excluded.phone_scope,
        version = member_directory_preferences.version + 1,
        updated_at = statement_timestamp()
    `;
    await tx`
      insert into member_directory_preference_events (
        member_id,
        previous_preferences,
        next_preferences,
        actor_auth_user_id,
        source,
        dedupe_key
      ) values (
        ${identity.memberId}::uuid,
        ${tx.json(previous)}::jsonb,
        ${tx.json(nextPreferences)}::jsonb,
        ${authUserId}::uuid,
        'member',
        ${`member-directory:${identity.memberId}:${crypto.randomUUID()}`}
      )
    `;
    if (input.card) {
      const { saveProfileCardSettings } = await import("./public-card-repository");
      await saveProfileCardSettings(tx, identity, true, input.card);
    }
  }).catch(rethrowMemberTagConflict);
  const profile = await getMemberProfile(authUserId);
  if (!profile) throw new Error("Saved member profile could not be reloaded.");
  return profile;
}

type ExperienceRow = {
  audience_label: string | null;
  ends_at: Date | string | null;
  external_registration_url: string | null;
  id: string;
  kind: string;
  location_label: string | null;
  meeting_link_metadata: unknown;
  registration_closes_at: Date | string | null;
  registration_mode: "external" | "internal" | "none";
  registration_opens_at: Date | string | null;
  registration_status: "cancelled" | "external_pending" | "registered" | "waitlisted" | null;
  slug: string;
  starts_at: Date | string;
  summary: string | null;
  timezone: string;
  title: string;
  visibility: "all_members" | "block" | "circle" | "invite_only" | "progression" | "public";
};

function experienceFromRow(row: ExperienceRow, invitedWithoutReservation = false): MemberExperienceSummary {
  const now = Date.now();
  const registrationClosed = (
    (row.registration_opens_at && new Date(row.registration_opens_at).getTime() > now) ||
    (row.registration_closes_at && new Date(row.registration_closes_at).getTime() < now) ||
    new Date(row.starts_at).getTime() < now
  );
  const registrationState: MemberExperienceSummary["registrationState"] =
    invitedWithoutReservation && row.registration_status !== "registered"
      ? "none"
      : row.registration_status === "waitlisted"
        ? "waitlisted"
        : row.registration_status === "registered"
          ? "registered"
          : registrationClosed && row.registration_mode !== "none"
            ? "closed"
            : row.registration_status === "cancelled"
              ? "cancelled"
              : row.registration_mode === "external"
                ? "external"
                : row.registration_mode === "internal"
                  ? "available"
                  : "none";
  const communityHref = row.visibility === "public"
    ? publicEventDetailHref(row.slug)
    : null;
  const meetingAvailable = invitedWithoutReservation || row.registration_mode === "none" || row.registration_status === "registered";
  const meetingUrl = meetingAvailable && googleCommunicationUrlFromMetadata(
    "meet",
    row.meeting_link_metadata,
  )
    ? `/api/my/experiences/${encodeURIComponent(row.id)}/join`
    : null;
  return {
    audienceLabel: row.audience_label ?? "Ruined Membership",
    detailHref: communityHref ?? `/my/experiences#experience-${row.id}`,
    endsAt: toIso(row.ends_at),
    id: row.id,
    kind: row.kind,
    locationLabel: row.location_label,
    meetingUrl,
    registrationHref:
      row.registration_mode === "external"
        ? row.external_registration_url
        : row.registration_mode === "internal"
          ? `/api/my/experiences/${row.id}/register`
          : null,
    registrationState,
    startsAt: toIso(row.starts_at)!,
    summary: row.summary,
    timezone: row.timezone,
    title: row.title,
  };
}

type CircleBaseRow = {
  block_id: string | null;
  block_name: string | null;
  block_status: MemberCircleSnapshot["block"] extends infer T
    ? T extends { status: infer S }
      ? S
      : never
    : never;
  circle_id: string;
  circle_name: string;
  circle_story: string | null;
  circle_status: NonNullable<MemberCircleSnapshot["circle"]>["status"];
};

type DirectoryRow = {
  member_id: string | null;
  member_tag: string | null;
  avatar_storage_path: string | null;
  bio: string | null;
  building_now: string | null;
  directory_id: string;
  display_name: string | null;
  email: string | null;
  is_self: boolean;
  location_label: string | null;
  phone: string | null;
};

function directoryPerson(row: DirectoryRow): PrivacySafePersonSummary {
  return {
    avatarUrl: safeMemberAvatarUrl(row.avatar_storage_path),
    bio: row.bio,
    buildingNow: row.building_now,
    displayName: row.display_name?.trim() || "Member",
    memberTag: row.member_tag ?? null,
    email: row.email,
    id: row.directory_id,
    isSelf: row.is_self,
    location: row.location_label,
    phone: row.phone,
  };
}

export async function getMemberCircle(
  authUserId: string,
  requestedCircleId?: string,
): Promise<MemberCircleSnapshot | null> {
  const identity = await requireMemberIdentity(authUserId);
  const access = deriveMemberAccessPolicy(identity, identity.cancellationEffectiveAt);
  if (!memberCan(access, "circle.read") || !memberCircleIsRevealed(identity)) {
    return {
      revealStatus: "locked",
      access,
      block: null,
      circle: null,
      communication: { chatHref: null, chatState: "unavailable" },
      meetings: [],
      members: [],
      resources: [],
      shaper: null,
    };
  }
  const sql = getApplicationDatabase();
  const circleRows = await sql<Array<CircleBaseRow>>`
    select
      circle.id as circle_id,
      circle.name as circle_name,
      circle.story as circle_story,
      circle.status as circle_status,
      membership_block.id as block_id,
      membership_block.name as block_name,
      membership_block.status as block_status
    from circle_member_assignments member_assignment
    join circles circle on circle.id = member_assignment.circle_id
    left join block_circle_assignments block_assignment
      on block_assignment.circle_id = circle.id
      and block_assignment.ended_at is null
    left join membership_blocks membership_block
      on membership_block.id = block_assignment.block_id
    where member_assignment.member_id = ${identity.memberId}::uuid
      and private.ruined_circle_seat_is_revealed(member_assignment.member_id, member_assignment.circle_id)
      and member_assignment.ended_at is null
      and member_assignment.assigned_at <= statement_timestamp()
      and circle.status in ('forming', 'active')
      and (circle.status = 'forming' or circle.activated_at <= statement_timestamp())
      and (circle.ends_at is null or circle.ends_at >= statement_timestamp())
    order by (member_assignment.assignment_kind = 'primary') desc, circle.name, circle.id
  `;
  const circle = requestedCircleId === undefined ? circleRows[0] : circleRows.find(row => row.circle_id === requestedCircleId);
  if (!circle) {
    return {
      access,
      block: null,
      circle: null,
      communication: { chatHref: null, chatState: "unavailable" },
      meetings: [],
      members: [],
      resources: [],
      shaper: null,
    };
  }

  const googleLivemode = googleCommunicationLivemode();
  const [directoryRows, shaperRows, meetingRows, resourceRows, chatLinkRows] = await Promise.all([
    sql<Array<DirectoryRow>>`
      select
        'member:' || assignment.id::text as directory_id,
        target_member.id as member_id,
        target_member.id = ${identity.memberId}::uuid as is_self,
        coalesce(profile.display_name, profile.preferred_name, 'Member') as display_name,
        profile.member_tag,
        case
          when target_member.id = ${identity.memberId}::uuid
            or (preference.avatar_visible)
          then profile.avatar_storage_path
        end as avatar_storage_path,
        case
          when target_member.id = ${identity.memberId}::uuid
            or (preference.location_visible)
          then profile.location_label
        end as location_label,
        profile.bio,
        case
          when target_member.id = ${identity.memberId}::uuid
            or (preference.building_visible)
          then profile.building_now
        end as building_now,
        case
          when target_member.id = ${identity.memberId}::uuid
            or (
              preference.email_scope = 'circle'
            )
          then primary_email.email
        end as email,
        case
          when target_member.id = ${identity.memberId}::uuid
            or (
              preference.phone_scope = 'circle'
            )
          then private_profile.mobile_e164
        end as phone
      from circle_member_assignments assignment
      join ruined_members target_member on target_member.id = assignment.member_id
      left join person_profiles profile on profile.person_id = target_member.person_id
      left join person_private_profiles private_profile on private_profile.person_id = target_member.person_id
      left join member_directory_preferences preference on preference.member_id = target_member.id
      left join lateral (
        select email_address.email
        from person_email_addresses email_address
        where email_address.person_id = target_member.person_id
          and email_address.retired_at is null
        order by email_address.is_primary desc, email_address.created_at
        limit 1
      ) primary_email on true
      where assignment.circle_id = ${circle.circle_id}::uuid
        and target_member.deleted_at is null
        and private.ruined_member_profile_released(target_member.id)
        and assignment.ended_at is null
        and assignment.assigned_at <= statement_timestamp()
      order by assignment.assigned_at, assignment.id
    `,
    sql<Array<DirectoryRow>>`
      select
        'shaper:' || staff_assignment.id::text as directory_id,
        shaper_member.id as member_id,
        platform_user.auth_user_id = ${authUserId}::uuid as is_self,
        coalesce(profile.display_name, profile.preferred_name, 'Circle Supporter') as display_name,
        profile.member_tag,
        case when platform_user.auth_user_id = ${authUserId}::uuid
          or (preference.avatar_visible)
          then profile.avatar_storage_path end as avatar_storage_path,
        case when platform_user.auth_user_id = ${authUserId}::uuid
          or (preference.location_visible)
          then profile.location_label end as location_label,
        profile.bio,
        case when platform_user.auth_user_id = ${authUserId}::uuid
          or (preference.building_visible)
          then profile.building_now end as building_now,
        case when platform_user.auth_user_id = ${authUserId}::uuid
          or (preference.email_scope = 'circle')
          then primary_email.email end as email,
        case when platform_user.auth_user_id = ${authUserId}::uuid
          or (preference.phone_scope = 'circle')
          then private_profile.mobile_e164 end as phone
      from circle_staff_assignments staff_assignment
      join platform_users platform_user
        on platform_user.auth_user_id = staff_assignment.auth_user_id
        and platform_user.status = 'active'
      left join person_profiles profile on profile.person_id = platform_user.person_id
      left join person_private_profiles private_profile on private_profile.person_id = platform_user.person_id
      left join ruined_members shaper_member on shaper_member.person_id = platform_user.person_id
      left join member_directory_preferences preference on preference.member_id = shaper_member.id
      left join lateral (
        select email_address.email
        from person_email_addresses email_address
        where email_address.person_id = platform_user.person_id
          and email_address.retired_at is null
          and email_address.verification_state = 'verified'
        order by email_address.is_primary desc, email_address.created_at
        limit 1
      ) primary_email on true
      where staff_assignment.circle_id = ${circle.circle_id}::uuid
        and staff_assignment.role_slug = 'circle_leader'
        and (shaper_member.id is null or private.ruined_member_profile_released(shaper_member.id))
        and staff_assignment.ended_at is null
        and staff_assignment.assigned_at <= statement_timestamp()
        and exists (
          select 1 from platform_role_grants shaper_grant
          where shaper_grant.auth_user_id = platform_user.auth_user_id
            and shaper_grant.role_slug in ('circle_leader', 'ops_admin')
            and shaper_grant.revoked_at is null
        )
      order by staff_assignment.assigned_at desc
      limit 1
    `,
    sql<Array<ExperienceRow>>`
      select
        experience.id,
        experience.slug,
        experience.kind,
        experience.title,
        experience.summary,
        experience.starts_at,
        experience.ends_at,
        experience.timezone,
        experience.location_label,
        experience.registration_mode,
        experience.registration_opens_at,
        experience.registration_closes_at,
        experience.external_registration_url,
        experience.visibility,
        meet_link.metadata as meeting_link_metadata,
        registration.status as registration_status,
        ${circle.circle_name}::text as audience_label
      from experiences experience
      left join experience_registrations registration
        on registration.experience_id = experience.id
        and registration.person_id = ${identity.personId}::uuid
      left join integration_entity_links meet_link
        on meet_link.provider = 'google'
        and meet_link.local_entity_type = 'experience'
        and meet_link.local_entity_id = experience.id::text
        and meet_link.external_entity_type = 'meet_space'
        and meet_link.livemode = ${googleLivemode}
      where experience.circle_id = ${circle.circle_id}::uuid
        and experience.kind = 'circle_meeting'
        and experience.visibility = 'circle'
        and ${circle.circle_status === "active"}
        and experience.status in ('published', 'completed')
      order by (coalesce(experience.ends_at,experience.starts_at) >= statement_timestamp()) desc,
        case when coalesce(experience.ends_at,experience.starts_at) >= statement_timestamp() then experience.starts_at end asc,
        experience.starts_at desc, experience.id
      limit 12
    `,
    sql<Array<{ description: string | null; href: string; id: string; label: string }>>`
      select
        circle_resource.id,
        resource.title as label,
        resource.summary as description,
        '/my/learn/' || resource.slug as href
      from circle_resources circle_resource
      join learning_resource_versions resource_version
        on resource_version.id = circle_resource.learning_resource_version_id
      join learning_resources resource
        on resource.id = resource_version.learning_resource_id
      where circle_resource.circle_id = ${circle.circle_id}::uuid
        and circle_resource.ended_at is null
        and ${circle.circle_status === "active"}
        and resource.status = 'published'
      order by circle_resource.is_pinned desc, circle_resource.position, circle_resource.created_at
    `,
    sql<Array<{ metadata: unknown }>>`
      select link.metadata
      from integration_entity_links link
      where link.provider = 'google'
        and link.local_entity_type = 'circle'
        and link.local_entity_id = ${circle.circle_id}
        and link.external_entity_type = 'chat_space'
        and link.livemode = ${googleLivemode}
      limit 1
    `,
  ]);

  // Resolve only people already visible in this viewer's Circle. Public profile
  // eligibility remains separate from private Circle contact sharing.
  const { getPublicMemberProfileLinks } = await import("./public-card-repository");
  const publicProfileLinks = await getPublicMemberProfileLinks(
    [...directoryRows, ...shaperRows].flatMap((row) => row.member_id ? [row.member_id] : []),
    sql,
  );
  const circlePerson = (row: DirectoryRow): PrivacySafePersonSummary => ({
    ...directoryPerson(row),
    publicProfileHref: row.member_id ? publicProfileLinks.get(row.member_id) ?? null : null,
  });
  const members = directoryRows.map(circlePerson);
  const chatReady = circle.circle_status === "active" && Boolean(
    googleCommunicationUrlFromMetadata("chat", chatLinkRows[0]?.metadata),
  );
  return {
    access,
    block:
      circle.block_id && circle.block_name && circle.block_status
        ? { id: circle.block_id, name: circle.block_name, status: circle.block_status }
        : null,
    revealStatus: "revealed",
    availableCircles: circleRows.map(row => ({ id: row.circle_id, name: row.circle_name })),
    circle: {
      story: circle.circle_story,
      id: circle.circle_id,
      name: circle.circle_name,
      status: circle.circle_status,
    },
    communication: {
      chatHref: chatReady ? (circleRows.length > 1 ? `/api/my/circle/chat?circleId=${circle.circle_id}` : "/api/my/circle/chat") : null,
      chatState: chatReady ? "ready" : "unavailable",
    },
    meetings: meetingRows.map(row => experienceFromRow(row)),
    members,
    resources: resourceRows,
    shaper: shaperRows[0] ? circlePerson(shaperRows[0]) : null,
  };
}

export async function getMemberCircleChatDestination(
  authUserId: string,
  requestedCircleId?: string,
): Promise<string | null> {
  const identity = await requireMemberIdentity(authUserId);
  requireMemberCapability(identity, "circle.read");
  if (!memberCircleIsRevealed(identity) || (requestedCircleId !== undefined && !UUID.test(requestedCircleId))) return null;
  const sql = getApplicationDatabase();
  const googleLivemode = googleCommunicationLivemode();
  const rows = await sql<Array<{ metadata: unknown }>>`
    select link.metadata
    from circle_member_assignments member_assignment
    join circles circle
      on circle.id = member_assignment.circle_id
      and circle.status = 'active'
      and circle.activated_at <= statement_timestamp()
      and (circle.ends_at is null or circle.ends_at >= statement_timestamp())
    join integration_entity_links link
      on link.provider = 'google'
      and link.local_entity_type = 'circle'
      and link.local_entity_id = member_assignment.circle_id::text
      and link.external_entity_type = 'chat_space'
      and link.livemode = ${googleLivemode}
    where member_assignment.member_id = ${identity.memberId}::uuid
      and private.ruined_circle_seat_is_revealed(member_assignment.member_id, member_assignment.circle_id)
      and (${requestedCircleId ?? null}::uuid is null or member_assignment.circle_id = ${requestedCircleId ?? null}::uuid)
      and member_assignment.ended_at is null
      and member_assignment.assigned_at <= statement_timestamp()
    order by (member_assignment.assignment_kind = 'primary') desc, circle.name, circle.id
    limit 1
  `;
  return googleCommunicationUrlFromMetadata("chat", rows[0]?.metadata);
}

export async function getMemberExperienceMeetingDestination(
  authUserId: string,
  experienceId: string,
): Promise<string | null> {
  if (!UUID.test(experienceId)) {
    throw new MembershipInputError("That experience is not valid.");
  }
  const identity = await requireMemberIdentity(authUserId);
  const access = deriveMemberAccessPolicy(identity, identity.cancellationEffectiveAt);
  const fullExperienceAccess = memberCan(access, "experiences.member");
  const invitedExperienceIds = await getEligibleExplicitExperienceInvitationIds(authUserId);
  if (!fullExperienceAccess && !memberCan(access, "circle.read") && !invitedExperienceIds.includes(experienceId)) throw new MembershipAccessDeniedError();
  const sql = getApplicationDatabase();
  const googleLivemode = googleCommunicationLivemode();
  const rows = await sql<Array<{ metadata: unknown }>>`
    with membership_scope as (
      select lifecycle.current_progression_level_slug,
        array_remove(array_agg(distinct active_circle.id), null) as circle_ids,
        array_remove(array_agg(distinct block_assignment.block_id), null) as block_ids
      from member_lifecycle lifecycle
      left join circle_member_assignments seat on seat.member_id = lifecycle.member_id
        and seat.ended_at is null and seat.assigned_at <= statement_timestamp()
      left join circles active_circle on active_circle.id = seat.circle_id
        and private.ruined_circle_seat_is_revealed(lifecycle.member_id, seat.circle_id)
      left join block_circle_assignments block_assignment on block_assignment.circle_id = active_circle.id
        and block_assignment.ended_at is null
      where lifecycle.member_id = ${identity.memberId}::uuid
      group by lifecycle.member_id, lifecycle.current_progression_level_slug
    )
    select link.metadata
    from experiences experience
    join integration_entity_links link
      on link.provider = 'google'
      and link.local_entity_type = 'experience'
      and link.local_entity_id = experience.id::text
      and link.external_entity_type = 'meet_space'
      and link.livemode = ${googleLivemode}
    left join experience_registrations registration
      on registration.experience_id = experience.id
      and registration.person_id = ${identity.personId}::uuid
    cross join membership_scope scope
    where experience.id = ${experienceId}::uuid
      and experience.status in ('published', 'completed')
      and (${fullExperienceAccess} or (experience.visibility = 'circle' and experience.circle_id = any(scope.circle_ids))
        or experience.id = any(${sql.array(invitedExperienceIds)}::uuid[]))
      and (
        experience.registration_mode = 'none'
        or registration.status = 'registered'
        or experience.id = any(${sql.array(invitedExperienceIds)}::uuid[])
      )
      and (
        experience.id = any(${sql.array(invitedExperienceIds)}::uuid[])
        or experience.visibility in ('public', 'all_members')
        or (experience.visibility = 'circle' and experience.circle_id = any(scope.circle_ids))
        or (experience.visibility = 'block' and experience.block_id = any(scope.block_ids))
        or (
          experience.visibility = 'progression'
          and experience.progression_level_slug = scope.current_progression_level_slug
        )
        or (
          experience.visibility = 'invite_only'
          and registration.status in ('external_pending', 'registered', 'waitlisted')
        )
      )
    limit 1
  `;
  return googleCommunicationUrlFromMetadata("meet", rows[0]?.metadata);
}

export async function getMemberExperiences(
  authUserId: string,
): Promise<MemberExperiencesSnapshot | null> {
  const identity = await requireMemberIdentity(authUserId);
  const access = deriveMemberAccessPolicy(identity, identity.cancellationEffectiveAt);
  const now = Date.now();
  const fullExperienceAccess = memberCan(access, "experiences.member");
  const invitedExperienceIds = await getEligibleExplicitExperienceInvitationIds(authUserId);
  const publicEvents = await getPublicCommunityEvents();
  if (!fullExperienceAccess && !memberCan(access, "circle.read") && !invitedExperienceIds.length) {
    return {
      access,
      past: [],
      upcoming: mergeUpcomingPublicMemberExperiences([], now, publicEvents),
    };
  }
  const sql = getApplicationDatabase();
  const googleLivemode = googleCommunicationLivemode();
  const rows = await sql<Array<ExperienceRow>>`
    with membership_scope as (
      select lifecycle.current_progression_level_slug,
        array_remove(array_agg(distinct active_circle.id), null) as circle_ids,
        array_remove(array_agg(distinct block_assignment.block_id), null) as block_ids
      from member_lifecycle lifecycle
      left join circle_member_assignments seat on seat.member_id = lifecycle.member_id
        and seat.ended_at is null and seat.assigned_at <= statement_timestamp()
      left join circles active_circle on active_circle.id = seat.circle_id
        and private.ruined_circle_seat_is_revealed(lifecycle.member_id, seat.circle_id)
      left join block_circle_assignments block_assignment on block_assignment.circle_id = active_circle.id
        and block_assignment.ended_at is null
      where lifecycle.member_id = ${identity.memberId}::uuid
      group by lifecycle.member_id, lifecycle.current_progression_level_slug
    )
    select
      experience.id,
      experience.slug,
      experience.kind,
      experience.title,
      experience.summary,
      experience.starts_at,
      experience.ends_at,
      experience.timezone,
      experience.location_label,
      experience.registration_mode,
      experience.registration_opens_at,
      experience.registration_closes_at,
      experience.external_registration_url,
      experience.visibility,
      meet_link.metadata as meeting_link_metadata,
      registration.status as registration_status,
      case experience.visibility
        when 'circle' then case when experience.circle_id = any(scope.circle_ids) then 'Your Circle' else 'Circle call' end
        when 'block' then case when experience.block_id = any(scope.block_ids) then 'Your Block' else 'Block call' end
        when 'progression' then 'Selected members'
        when 'public' then 'Ruined community'
        when 'invite_only' then 'Invited members'
        else 'All members'
      end as audience_label
    from experiences experience
    left join experience_registrations registration
      on registration.experience_id = experience.id
      and registration.person_id = ${identity.personId}::uuid
    left join integration_entity_links meet_link
      on meet_link.provider = 'google'
      and meet_link.local_entity_type = 'experience'
      and meet_link.local_entity_id = experience.id::text
      and meet_link.external_entity_type = 'meet_space'
      and meet_link.livemode = ${googleLivemode}
    cross join membership_scope scope
    where experience.status in ('published', 'completed')
      and (${fullExperienceAccess} or (experience.visibility = 'circle' and experience.circle_id = any(scope.circle_ids))
        or experience.id = any(${sql.array(invitedExperienceIds)}::uuid[]))
      and (
        experience.id = any(${sql.array(invitedExperienceIds)}::uuid[])
        or experience.visibility in ('public', 'all_members')
        or (experience.visibility = 'circle' and experience.circle_id = any(scope.circle_ids))
        or (experience.visibility = 'block' and experience.block_id = any(scope.block_ids))
        or (
          experience.visibility = 'progression'
          and experience.progression_level_slug = scope.current_progression_level_slug
        )
        or (
          experience.visibility = 'invite_only'
          and registration.status in ('external_pending', 'registered', 'waitlisted')
        )
      )
    order by experience.starts_at
  `;
  const standingFounderInvitation = await memberHasStandingFounderInvitation(sql, identity.memberId);
  const invitationSummary = (experience: MemberExperienceSummary): MemberExperienceSummary => {
    if (!invitedExperienceIds.includes(experience.id) || (!standingFounderInvitation && fullExperienceAccess)) return experience;
    // Standing founders and onboarding invitees can join directly. This does
    // not create a reservation or consume an event's member capacity.
    return {
      ...experience,
      registrationHref: null,
      registrationState: standingFounderInvitation && experience.registrationState !== "registered"
        ? "none"
        : experience.registrationState,
    };
  };
  const experiences = rows.map(row => invitationSummary(
    experienceFromRow(row, standingFounderInvitation && invitedExperienceIds.includes(row.id)),
  ));
  return {
    access,
    past: experiences
      .filter((experience) => new Date(experience.endsAt ?? experience.startsAt).getTime() < now)
      .reverse(),
    upcoming: mergeUpcomingPublicMemberExperiences(
      experiences.filter(
        (experience) => new Date(experience.endsAt ?? experience.startsAt).getTime() >= now,
      ),
      now,
      publicEvents,
    ).map(invitationSummary),
  };
}

export async function setMemberExperienceRegistration(
  authUserId: string,
  experienceId: string,
  action: "cancel" | "register",
): Promise<{ status: "cancelled" | "registered" | "waitlisted" }> {
  if (!UUID.test(experienceId)) {
    throw new MembershipInputError("That experience is not valid.");
  }
  const identity = await requireMemberIdentity(authUserId);
  const access = deriveMemberAccessPolicy(identity, identity.cancellationEffectiveAt);
  const fullExperienceAccess = memberCan(access, "experiences.member");
  if (!fullExperienceAccess && !memberCan(access, "circle.read")) throw new MembershipAccessDeniedError();
  const sql = getApplicationDatabase();
  const result = await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext(${experienceId}), 48)`;
    const experienceRows = await tx<
      Array<{
        block_id: string | null;
        capacity: number | null;
        circle_id: string | null;
        progression_level_slug: string | null;
        registration_closes_at: Date | string | null;
        registration_mode: "external" | "internal" | "none";
        registration_opens_at: Date | string | null;
        starts_at: Date | string;
        visibility: string;
        waitlist_enabled: boolean;
      }>
    >`
      with membership_scope as (
        select lifecycle.current_progression_level_slug,
          array_remove(array_agg(distinct active_circle.id), null) as circle_ids,
          array_remove(array_agg(distinct block_assignment.block_id), null) as block_ids
        from member_lifecycle lifecycle
        left join circle_member_assignments seat on seat.member_id = lifecycle.member_id
          and seat.ended_at is null and seat.assigned_at <= statement_timestamp()
        left join circles active_circle on active_circle.id = seat.circle_id
          and private.ruined_circle_seat_is_revealed(lifecycle.member_id, seat.circle_id)
        left join block_circle_assignments block_assignment on block_assignment.circle_id = active_circle.id
          and block_assignment.ended_at is null
        where lifecycle.member_id = ${identity.memberId}::uuid
        group by lifecycle.member_id, lifecycle.current_progression_level_slug
      )
      select
        experience.visibility,
        experience.circle_id,
        experience.block_id,
        experience.progression_level_slug,
        experience.registration_mode,
        experience.capacity,
        experience.waitlist_enabled,
        experience.registration_opens_at,
        experience.registration_closes_at,
        experience.starts_at
      from experiences experience
      cross join membership_scope scope
      where experience.id = ${experienceId}::uuid
        and experience.status = 'published'
        and (${fullExperienceAccess} or (experience.visibility = 'circle' and experience.circle_id = any(scope.circle_ids)))
        and (
          experience.visibility in ('public', 'all_members')
          or (experience.visibility = 'circle' and experience.circle_id = any(scope.circle_ids))
          or (experience.visibility = 'block' and experience.block_id = any(scope.block_ids))
          or (
            experience.visibility = 'progression'
            and experience.progression_level_slug = scope.current_progression_level_slug
          )
          or (
            experience.visibility = 'invite_only'
            and exists (
              select 1
              from experience_registrations invited_registration
              where invited_registration.experience_id = experience.id
                and invited_registration.person_id = ${identity.personId}::uuid
            )
          )
        )
      limit 1
      for update of experience
    `;
    const experience = experienceRows[0];
    if (!experience) throw new MembershipAccessDeniedError();
    // Re-read and lock current grants, billing, and Circle evidence inside the
    // admission transaction. The request's earlier identity snapshot may be stale.
    // Releasing an existing place must not require a fresh admission grant.
    if (action === "register" && !await memberEligibleForExperience(tx, experience, identity.memberId)) {
      throw new MembershipAccessDeniedError();
    }
    if (experience.registration_mode !== "internal") {
      throw new MembershipConflictError(
        experience.registration_mode === "external"
          ? "This experience uses its own registration page."
          : "This experience does not require registration.",
      );
    }

    const currentRows = await tx<Array<{
      id: string;
      person_id: string;
      status: "cancelled" | "external_pending" | "registered" | "waitlisted";
    }>>`
      select id, person_id, status
      from experience_registrations
      where experience_id = ${experienceId}::uuid
        and person_id = ${identity.personId}::uuid
        and member_id = ${identity.memberId}::uuid
      limit 1
      for update
    `;
    const current = currentRows[0];

    if (action === "cancel") {
      if (!current || current.status === "cancelled") {
        throw new MembershipConflictError("There is no current registration to cancel.");
      }
      await tx`
        update experience_registrations
        set
          status = 'cancelled',
          cancelled_at = statement_timestamp(),
          cancellation_reason = 'Member released place.',
          version = version + 1,
          updated_at = statement_timestamp()
        where id = ${current.id}::uuid
      `;
      await tx`
        insert into experience_registration_events (
          registration_id,
          experience_id,
          person_id,
          previous_status,
          next_status,
          source,
          actor_auth_user_id,
          reason,
          dedupe_key
        ) values (
          ${current.id}::uuid,
          ${experienceId}::uuid,
          ${identity.personId}::uuid,
          ${current.status},
          'cancelled',
          'member',
          ${authUserId}::uuid,
          'Member released place.',
          ${crypto.randomUUID()}
        )
      `;
      if (current.status === "registered") {
        const waiting = await tx<Array<{ id: string; person_id: string; member_id: string | null }>>`
          select id, person_id, member_id
          from experience_registrations
          where experience_id = ${experienceId}::uuid and status = 'waitlisted'
          order by waitlisted_at, registered_at, id
          for update
        `;
        let promoted: { id: string; person_id: string } | undefined;
        for (const candidate of waiting) {
          if (!await memberEligibleForExperience(tx, experience, candidate.member_id)) continue;
          const promotedRows = await tx<Array<{ id: string; person_id: string }>>`
            update experience_registrations registration
            set status = 'registered', promoted_at = statement_timestamp(),
              cancelled_at = null, cancellation_reason = null,
              version = registration.version + 1, updated_at = statement_timestamp()
            where registration.id = ${candidate.id}::uuid and registration.status = 'waitlisted'
            returning registration.id, registration.person_id
          `;
          promoted = promotedRows[0];
          if (promoted) break;
        }
        if (promoted) {
          await tx`
            insert into experience_registration_events (
              registration_id,
              experience_id,
              person_id,
              previous_status,
              next_status,
              source,
              reason,
              dedupe_key
            ) values (
              ${promoted.id}::uuid,
              ${experienceId}::uuid,
              ${promoted.person_id}::uuid,
              'waitlisted',
              'registered',
              'system',
              'Promoted when a place became available.',
              ${crypto.randomUUID()}
            )
          `;
        }
      }
      const calendarChanged = current.status === "registered"
        ? await markOpsExperienceCalendarPending(tx, {
            actorAuthUserId: authUserId,
            experienceId,
            reason: "attendees",
          })
        : false;
      return { calendarChanged, status: "cancelled" as const };
    }

    if (current?.status === "registered" || current?.status === "waitlisted") {
      return { calendarChanged: false, status: current.status };
    }
    const now = Date.now();
    if (
      (experience.registration_opens_at && new Date(experience.registration_opens_at).getTime() > now) ||
      (experience.registration_closes_at && new Date(experience.registration_closes_at).getTime() < now) ||
      new Date(experience.starts_at).getTime() < now
    ) {
      throw new MembershipConflictError("Registration is not currently open.");
    }

    const countRows = await tx<Array<{ registered_count: number }>>`
      select count(*)::int as registered_count
      from experience_registrations
      where experience_id = ${experienceId}::uuid
        and status = 'registered'
    `;
    const status: "registered" | "waitlisted" =
      experience.capacity !== null &&
      Number(countRows[0]?.registered_count ?? 0) >= experience.capacity
        ? "waitlisted"
        : "registered";
    if (status === "waitlisted" && !experience.waitlist_enabled) {
      throw new MembershipConflictError("This Experience is full.");
    }
    const registrationRows = await tx<Array<{
      id: string;
      status: "registered" | "waitlisted";
    }>>`
      insert into experience_registrations (
        experience_id,
        person_id,
        member_id,
        status,
        source,
        registered_at,
        waitlisted_at
      ) values (
        ${experienceId}::uuid,
        ${identity.personId}::uuid,
        ${identity.memberId}::uuid,
        ${status},
        'member',
        statement_timestamp(),
        case when ${status} = 'waitlisted' then statement_timestamp() end
      )
      on conflict (experience_id, person_id) do update
      set
        member_id = excluded.member_id,
        status = excluded.status,
        source = 'member',
        waitlisted_at = case
          when excluded.status = 'waitlisted' then statement_timestamp()
          else experience_registrations.waitlisted_at
        end,
        cancelled_at = null,
        cancellation_reason = null,
        version = experience_registrations.version + 1,
        updated_at = statement_timestamp()
      returning id, status
    `;
    const registration = registrationRows[0];
    if (!registration) throw new MembershipConflictError("Registration could not be saved.");
    await tx`
      insert into experience_registration_events (
        registration_id,
        experience_id,
        person_id,
        previous_status,
        next_status,
        source,
        actor_auth_user_id,
        dedupe_key
      ) values (
        ${registration.id}::uuid,
        ${experienceId}::uuid,
        ${identity.personId}::uuid,
        ${current?.status ?? null},
        ${registration.status},
        'member',
        ${authUserId}::uuid,
        ${crypto.randomUUID()}
      )
    `;
    const calendarChanged = registration.status === "registered"
      ? await markOpsExperienceCalendarPending(tx, {
          actorAuthUserId: authUserId,
          experienceId,
          reason: "attendees",
        })
      : false;
    return { calendarChanged, status: registration.status };
  });
  if (result.calendarChanged) {
    try {
      await syncMemberExperienceCalendar({
        actorAuthUserId: authUserId,
        expectedRegistrationStatus: result.status === "cancelled" ? "cancelled" : "registered",
        experienceId,
        requestKey: `member:${action}:${experienceId}:${crypto.randomUUID()}`,
      });
    } catch (error) {
      // Registration remains authoritative. The durable Calendar link stays
      // pending so an operator can retry without losing the member's place.
      console.error("Member registration Calendar reconciliation needs attention", {
        errorType: error instanceof Error ? error.name : "UnknownError",
        experienceId,
      });
    }
  }
  return { status: result.status };
}

function learningResourceType(
  value: string,
): MemberLearningResourceSummary["resourceType"] {
  if (value === "article" || value === "video" || value === "audio") return value;
  if (value === "link") return "external_link";
  return "download";
}

type LearningMediaMetadata = Pick<
  MemberLearningResourceSummary,
  | "captionsUrl"
  | "durationLabel"
  | "featured"
  | "presenter"
  | "thumbnailUrl"
  | "videoUrl"
>;

function metadataRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    try {
      return metadataRecord(JSON.parse(value));
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function metadataString(
  records: Array<Record<string, unknown> | null>,
  keys: string[],
): string | null {
  for (const record of records) {
    if (!record) continue;
    for (const key of keys) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
  return null;
}

function metadataBoolean(
  records: Array<Record<string, unknown> | null>,
  keys: string[],
): boolean {
  for (const record of records) {
    if (!record) continue;
    for (const key of keys) {
      const value = record[key];
      if (typeof value === "boolean") return value;
      if (value === 1 || value === "true") return true;
      if (value === 0 || value === "false") return false;
    }
  }
  return false;
}

function safeLearningMediaUrl(value: string | null): string | null {
  const candidate = value?.trim();
  if (!candidate) return null;
  if (candidate.startsWith("/") && !candidate.startsWith("//")) return candidate;
  try {
    const url = new URL(candidate);
    return url.protocol === "https:" ? candidate : null;
  } catch {
    return null;
  }
}

function directLearningVideoUrl(value: string | null): string | null {
  const safeUrl = safeLearningMediaUrl(value);
  if (!safeUrl) return null;
  const pathname = new URL(safeUrl, "https://ruined.local").pathname;
  return /\.(?:m3u8|mp4|ogg|ogv|webm)$/i.test(pathname) ? safeUrl : null;
}

function learningMediaMetadata(value: unknown): LearningMediaMetadata {
  const root = metadataRecord(value);
  const media = metadataRecord(root?.media);
  const records = [root, media];
  return {
    captionsUrl: safeLearningMediaUrl(
      metadataString(records, ["captionsUrl", "captions_url"]),
    ),
    durationLabel: metadataString(records, ["durationLabel", "duration_label", "duration"]),
    featured: metadataBoolean(records, ["featured", "isFeatured", "is_featured"]),
    presenter: metadataString(records, ["presenter", "instructor", "byline"]),
    thumbnailUrl: safeLearningMediaUrl(
      metadataString(records, ["thumbnailUrl", "thumbnail_url", "posterUrl", "poster_url"]),
    ),
    videoUrl: safeLearningMediaUrl(
      metadataString(records, ["videoUrl", "video_url", "playbackUrl", "playback_url"]),
    ),
  };
}

type LearningRow = {
  collection_id: string | null;
  collection_name: string | null;
  collection_slug: string | null;
  collection_summary: string | null;
  content_type: string;
  external_url: string | null;
  id: string;
  metadata: unknown;
  published_at: Date | string;
  slug: string;
  summary: string | null;
  title: string;
};

export async function getMemberLearning(
  authUserId: string,
): Promise<MemberLearningSnapshot | null> {
  const identity = await requireMemberIdentity(authUserId);
  const access = deriveMemberAccessPolicy(identity, identity.cancellationEffectiveAt);
  if (!memberCan(access, "learn.read")) {
    return { access, collections: [], uncollected: [] };
  }
  const sql = getApplicationDatabase();
  const rows = await sql<Array<LearningRow>>`
    with membership_scope as (
      select
        array_remove(array_agg(distinct active_circle.id), null) as circle_ids,
        array_remove(array_agg(distinct block_assignment.block_id), null) as block_ids,
        lifecycle.current_progression_level_slug
      from member_lifecycle lifecycle
      left join circle_member_assignments member_assignment
        on member_assignment.member_id = lifecycle.member_id
        and private.ruined_circle_seat_is_revealed(lifecycle.member_id, member_assignment.circle_id)
        and member_assignment.ended_at is null
        and member_assignment.assigned_at <= statement_timestamp()
      left join circles active_circle
        on active_circle.id = member_assignment.circle_id
        and active_circle.status = 'active'
        and active_circle.activated_at <= statement_timestamp()
        and (active_circle.ends_at is null or active_circle.ends_at >= statement_timestamp())
      left join block_circle_assignments block_assignment
        on block_assignment.circle_id = active_circle.id
        and block_assignment.ended_at is null
      where lifecycle.member_id = ${identity.memberId}::uuid
      group by lifecycle.current_progression_level_slug
    )
    select
      resource.id,
      resource.slug,
      resource.title,
      resource.summary,
      resource.content_type,
      resource.published_at,
      resource_version.external_url,
      resource_version.metadata,
      collection.id as collection_id,
      collection.slug as collection_slug,
      collection.name as collection_name,
      collection.summary as collection_summary
    from learning_resources resource
    left join learning_resource_versions resource_version
      on resource_version.id = resource.current_version_id
    left join learning_collections collection
      on collection.id = resource.collection_id
      and collection.status = 'published'
    cross join membership_scope scope
    where resource.status = 'published'
      and (resource.collection_id is null or collection.id is not null)
      and exists (
        select 1
        from learning_resource_targets target
        where target.learning_resource_id = resource.id
          and (
            target.audience_type = 'all_members'
            or (target.audience_type = 'circle' and target.circle_id = any(scope.circle_ids))
            or (target.audience_type = 'block' and target.block_id = any(scope.block_ids))
            or (
              target.audience_type = 'progression'
              and target.progression_level_slug = scope.current_progression_level_slug
            )
          )
      )
    order by collection.position nulls last, resource.position, resource.published_at desc
  `;
  const summaries = new Map<string, MemberLearningResourceSummary>();
  for (const row of rows) {
    const media = learningMediaMetadata(row.metadata);
    const resourceType = learningResourceType(row.content_type);
    summaries.set(row.id, {
      captionsUrl: media.captionsUrl,
      collectionName: row.collection_name,
      durationLabel: media.durationLabel,
      featured: media.featured,
      href: `/my/library/${row.slug}`,
      id: row.id,
      presenter: media.presenter,
      publishedAt: toIso(row.published_at)!,
      resourceType,
      summary: row.summary,
      thumbnailUrl: media.thumbnailUrl,
      title: row.title,
      videoUrl:
        directLearningVideoUrl(media.videoUrl) ??
        (resourceType === "video" ? directLearningVideoUrl(row.external_url) : null),
    });
  }
  const collections = new Map<string, MemberLearningSnapshot["collections"][number]>();
  for (const row of rows) {
    if (!row.collection_id || !row.collection_name || !row.collection_slug) continue;
    const current = collections.get(row.collection_id) ?? {
      description: row.collection_summary,
      id: row.collection_id,
      name: row.collection_name,
      resources: [],
      slug: row.collection_slug,
    };
    current.resources.push(summaries.get(row.id)!);
    collections.set(row.collection_id, current);
  }
  return {
    access,
    collections: [...collections.values()],
    uncollected: rows
      .filter((row) => !row.collection_id)
      .map((row) => summaries.get(row.id)!),
  };
}

export async function getMemberLearningResource(
  authUserId: string,
  slug: string,
): Promise<MemberLearningResourceDetail | null> {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) return null;
  const identity = await requireMemberIdentity(authUserId);
  const access = deriveMemberAccessPolicy(identity, identity.cancellationEffectiveAt);
  const fullLearningAccess = memberCan(access, "learn.read");
  const circleLearningAccess = memberCan(access, "circle.read");
  if (!fullLearningAccess && !circleLearningAccess) return null;
  const sql = getApplicationDatabase();
  const rows = await sql<
    Array<{
      body_text: string | null;
      collection_name: string | null;
      content_type: string;
      external_url: string | null;
      metadata: unknown;
      published_at: Date | string;
      slug: string;
      storage_bucket: string | null;
      storage_path: string | null;
      summary: string | null;
      title: string;
      version: number;
    }>
  >`
    with membership_scope as (
      select
        array_remove(array_agg(distinct active_circle.id), null) as circle_ids,
        array_remove(array_agg(distinct block_assignment.block_id), null) as block_ids,
        lifecycle.current_progression_level_slug
      from member_lifecycle lifecycle
      left join circle_member_assignments member_assignment
        on member_assignment.member_id = lifecycle.member_id
        and private.ruined_circle_seat_is_revealed(lifecycle.member_id, member_assignment.circle_id)
        and member_assignment.ended_at is null
        and member_assignment.assigned_at <= statement_timestamp()
      left join circles active_circle
        on active_circle.id = member_assignment.circle_id
        and active_circle.status = 'active'
        and active_circle.activated_at <= statement_timestamp()
        and (active_circle.ends_at is null or active_circle.ends_at >= statement_timestamp())
      left join block_circle_assignments block_assignment
        on block_assignment.circle_id = active_circle.id
        and block_assignment.ended_at is null
      where lifecycle.member_id = ${identity.memberId}::uuid
      group by lifecycle.current_progression_level_slug
    )
    select
      resource.title,
      resource.slug,
      resource.summary,
      resource.content_type,
      resource.published_at,
      collection.name as collection_name,
      resource_version.version,
      resource_version.body_text,
      resource_version.external_url,
      resource_version.metadata,
      resource_version.storage_bucket,
      resource_version.storage_path
    from learning_resources resource
    join learning_resource_versions resource_version
      on resource_version.id = resource.current_version_id
    left join learning_collections collection
      on collection.id = resource.collection_id and collection.status = 'published'
    cross join membership_scope scope
    where resource.slug = ${slug}
      and resource.status = 'published'
      and (resource.collection_id is null or collection.id is not null)
      and ((${fullLearningAccess} and exists (
        select 1
        from learning_resource_targets target
        where target.learning_resource_id = resource.id
          and (
            target.audience_type = 'all_members'
            or (target.audience_type = 'circle' and target.circle_id = any(scope.circle_ids))
            or (target.audience_type = 'block' and target.block_id = any(scope.block_ids))
            or (
              target.audience_type = 'progression'
              and target.progression_level_slug = scope.current_progression_level_slug
            )
          )
      )) or (${circleLearningAccess} and exists (
        select 1
        from circle_resources assigned_resource
        join learning_resource_versions assigned_version
          on assigned_version.id = assigned_resource.learning_resource_version_id
        where assigned_resource.circle_id = any(scope.circle_ids)
          and assigned_resource.ended_at is null
          and assigned_version.learning_resource_id = resource.id
      )))
    limit 1
  `;
  const row = rows[0];
  if (!row) return null;
  const media = learningMediaMetadata(row.metadata);
  const resourceType = learningResourceType(row.content_type);
  return {
    access,
    bodyMarkdown: row.body_text,
    captionsUrl: media.captionsUrl,
    collectionName: row.collection_name,
    durationLabel: media.durationLabel,
    externalUrl: row.external_url,
    featured: media.featured,
    presenter: media.presenter,
    publishedAt: toIso(row.published_at)!,
    resourceType,
    slug: row.slug,
    storageBucket: row.storage_bucket,
    storagePath: row.storage_path,
    summary: row.summary,
    thumbnailUrl: media.thumbnailUrl,
    title: row.title,
    version: row.version,
    videoUrl:
      directLearningVideoUrl(media.videoUrl) ??
      (resourceType === "video" ? directLearningVideoUrl(row.external_url) : null),
  };
}

export type MemberFoundationRequirements = {
  futureLetter: { completed: boolean; completedAt: string | null };
  timeline: { completed: boolean; completedAt: string | null; entryCount: number };
};

export async function getMemberFoundationRequirements(
  authUserId: string,
): Promise<MemberFoundationRequirements> {
  const identity = await requireMemberIdentity(authUserId);
  const access = deriveMemberAccessPolicy(identity, identity.cancellationEffectiveAt);
  if (!memberCan(access, "foundations.summary")) {
    return {
      futureLetter: { completed: false, completedAt: null },
      timeline: { completed: false, completedAt: null, entryCount: 0 },
    };
  }
  const sql = getApplicationDatabase();
  const rows = await sql<
    Array<{
      entry_count: number;
      future_letter_completed_at: Date | string | null;
      timeline_completed_at: Date | string | null;
    }>
  >`
    with current_enrollment as (
      select enrollment.id
      from foundation_enrollments enrollment
      where enrollment.member_id = ${identity.memberId}::uuid
      order by
        case enrollment.status
          when 'in_progress' then 0
          when 'not_started' then 1
          when 'paused' then 2
          when 'completed' then 3
          else 4
        end,
        enrollment.enrolled_at desc
      limit 1
    ), current_completion as (
      select distinct on (completion.requirement_slug)
        completion.requirement_slug,
        completion.completed_at
      from member_foundation_requirement_completions completion
      join current_enrollment enrollment
        on enrollment.id = completion.foundation_enrollment_id
      where completion.state = 'completed'
        and not exists (
          select 1
          from member_foundation_requirement_completions revocation
          where revocation.supersedes_completion_id = completion.id
            and revocation.state = 'revoked'
        )
      order by completion.requirement_slug, completion.completion_version desc
    )
    select
      (
        select count(*)::int
        from member_journal_entries timeline
        where timeline.member_id = ${identity.memberId}::uuid
          and timeline.deleted_at is null and timeline.include_on_timeline
          and (timeline.visibility = 'private' or (timeline.visibility = 'public' and timeline.timeline_reflection is not null))
      ) as entry_count,
      (
        select completed_at
        from current_completion
        where requirement_slug = 'timeline'
      ) as timeline_completed_at,
      (
        select completed_at
        from current_completion
        where requirement_slug = 'future_letter'
      ) as future_letter_completed_at
  `;
  const row = rows[0] ?? {
    entry_count: 0,
    future_letter_completed_at: null,
    timeline_completed_at: null,
  };
  return {
    futureLetter: {
      completed: Boolean(row.future_letter_completed_at),
      completedAt: toIso(row.future_letter_completed_at),
    },
    timeline: {
      completed: Boolean(row.timeline_completed_at),
      completedAt: toIso(row.timeline_completed_at),
      entryCount: Number(row.entry_count),
    },
  };
}

export async function getMemberRecord(
  authUserId: string,
): Promise<MemberRecordSummary | undefined> {
  const identity = await requireMemberIdentity(authUserId);
  const access = requireMemberCapability(identity, "home.read");
  if (access.mode === "entry" || access.mode === "limited" || access.mode === "suspended") {
    return undefined;
  }
  const sql = getApplicationDatabase();
  const rows = await sql<Array<{
    milestones: MemberRecordSummary["milestones"];
    attended_experiences: MemberRecordSummary["attendedExperiences"];
    milestone_count: number | string;
    attended_count: number | string;
    credited_count: number | string;
    artifact_count: number | string;
  }>>`
    with visible_awards as (
      select award.id
      from artifact_awards award
      where award.member_id = ${identity.memberId}::uuid
        and award.person_id = ${identity.personId}::uuid
        and award.status in ('awarded', 'in_fulfillment', 'fulfilled')
        and award.revoked_at is null
        and award.awarded_at <= statement_timestamp()
    ), visible_milestones as (
      select milestone.id, milestone.milestone_type, milestone.title, milestone.occurred_at
      from member_milestones milestone
      where milestone.member_id = ${identity.memberId}::uuid
        and milestone.person_id = ${identity.personId}::uuid
        and milestone.visibility in ('member', 'circle')
        and milestone.occurred_at <= statement_timestamp()
        and (
          milestone.source_entity_type is distinct from 'artifact_award'
          or exists (
            select 1 from visible_awards award
            where award.id::text = milestone.source_entity_id
          )
        )
    ), latest_attendance as (
      -- Select the correction first, including person-linked events recorded
      -- before membership. Filtering states here would resurrect revoked visits.
      select distinct on (attendance.experience_id, attendance.person_id)
        attendance.experience_id, attendance.member_id,
        attendance.event_type, attendance.occurred_at
      from experience_attendance_events attendance
      where attendance.person_id = ${identity.personId}::uuid
        and attendance.occurred_at <= statement_timestamp()
      order by attendance.experience_id, attendance.person_id,
        attendance.occurred_at desc, attendance.id desc
    ), confirmed_experiences as (
      select experience.id, experience.title, experience.kind,
        experience.starts_at, experience.timezone, experience.location_label,
        attendance.event_type, attendance.occurred_at
      from latest_attendance attendance
      join experiences experience on experience.id = attendance.experience_id
      where (attendance.member_id = ${identity.memberId}::uuid or attendance.member_id is null)
        and attendance.event_type in ('attended', 'credited')
        and experience.starts_at <= statement_timestamp()
    )
    select
      (select count(*) from visible_milestones) as milestone_count,
      (select count(*) from confirmed_experiences where event_type = 'attended') as attended_count,
      (select count(*) from confirmed_experiences where event_type = 'credited') as credited_count,
      (select count(*) from visible_awards) as artifact_count,
      coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', recent.id,
          'type', recent.milestone_type,
          'title', recent.title,
          'occurredAt', recent.occurred_at
        ) order by recent.occurred_at desc, recent.id desc)
        from (
          select * from visible_milestones
          order by occurred_at desc, id desc
          limit 24
        ) recent
      ), '[]'::jsonb) as milestones,
      coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', recent.id,
          'title', recent.title,
          'kind', recent.kind,
          'startsAt', recent.starts_at,
          'timezone', recent.timezone,
          'locationLabel', recent.location_label,
          'attendanceState', recent.event_type,
          'recordedAt', recent.occurred_at
        ) order by recent.starts_at desc, recent.id desc)
        from (
          select * from confirmed_experiences
          order by starts_at desc, id desc
          limit 24
        ) recent
      ), '[]'::jsonb) as attended_experiences
  `;
  const row = rows[0];
  return {
    milestones: (row?.milestones ?? []).map((milestone) => ({
      ...milestone,
      occurredAt: toIso(milestone.occurredAt)!,
    })),
    attendedExperiences: (row?.attended_experiences ?? []).map((experience) => ({
      ...experience,
      startsAt: toIso(experience.startsAt)!,
      recordedAt: toIso(experience.recordedAt)!,
    })),
    totals: {
      milestones: Number(row?.milestone_count ?? 0),
      attendedExperiences: Number(row?.attended_count ?? 0),
      creditedExperiences: Number(row?.credited_count ?? 0),
      artifacts: Number(row?.artifact_count ?? 0),
    },
  };
}

export async function getMemberProfileHome(
  authUserId: string,
): Promise<MemberProfileHomeSnapshot | null> {
  const identity = await requireMemberIdentity(authUserId);
  const access = requireMemberCapability(identity, "home.read");
  const sql = getApplicationDatabase();
  // These reads share the identity validated for this request. The full legacy
  // dashboard below remains available to consumers that actually need it.
  const [profile, memberRows, badges] = await Promise.all([
    getMemberProfile(authUserId, sql, identity),
    sql<Array<{ member_since: Date | string | null; member_number: number | null }>>`
      select membership_activated_at as member_since, member_number
      from ruined_members
      where id = ${identity.memberId}::uuid
      limit 1
    `,
    getMemberBadges(identity.memberId),
  ]);
  if (!profile) return null;
  return {
    access,
    avatarUrl: profile.directory.avatarUrl,
    badges,
    displayName: profile.directory.displayName,
    identity,
    memberNumber: memberRows[0]?.member_number ?? null,
    memberSince: toIso(memberRows[0]?.member_since),
    profile: {
      bio: profile.directory.bio,
      buildingNow: profile.directory.buildingNow,
      directoryStatus: profile.preferences.directoryStatus,
      displayName: profile.directory.displayName,
      fullName: profile.directory.fullName,
      location: profile.directory.location,
      memberTag: profile.directory.memberTag,
      preferredName: profile.directory.preferredName?.trim() || null,
      timezone: profile.directory.timezone,
    },
  };
}

export async function getMemberHome(
  authUserId: string,
): Promise<MemberHomeSnapshot | null> {
  const identity = await requireMemberIdentity(authUserId);
  const access = requireMemberCapability(identity, "home.read");
  const sql = getApplicationDatabase();
  const foundationSummaryAllowed = memberCan(access, "foundations.summary");
  const foundationRowsPromise = foundationSummaryAllowed
    ? sql<
        Array<{
          completed_units: number;
          progress_percent: number | string;
          total_units: number;
        }>
      >`
        with current_enrollment as (
          select enrollment.id, enrollment.foundation_version_id, enrollment.progress_percent
          from foundation_enrollments enrollment
          where enrollment.member_id = ${identity.memberId}::uuid
          order by
            case enrollment.status
              when 'in_progress' then 0
              when 'not_started' then 1
              when 'paused' then 2
              when 'completed' then 3
              else 4
            end,
            enrollment.enrolled_at desc
          limit 1
        )
        select
          coalesce(enrollment.progress_percent, 0) as progress_percent,
          (
            select count(*)::int
            from foundation_units unit
            where unit.foundation_version_id = enrollment.foundation_version_id
              and unit.is_required
          ) as total_units,
          (
            select count(*)::int
            from foundation_unit_progress progress
            where progress.enrollment_id = enrollment.id
              and progress.status = 'completed'
          ) as completed_units
        from current_enrollment enrollment
      `
    : Promise.resolve([]);
  const memberSinceRowsPromise = sql<
    Array<{ member_since: Date | string | null; member_number: number | null }>
  >`
    select membership_activated_at as member_since, member_number
    from ruined_members
    where id = ${identity.memberId}::uuid
    limit 1
  `;
  const [
    profile,
    circle,
    experiences,
    artifacts,
    updates,
    requirements,
    foundationRows,
    memberSinceRows,
    record,
    badges,
  ] = await Promise.all([
      getMemberProfile(authUserId),
      getMemberCircle(authUserId),
      getMemberExperiences(authUserId),
      getMemberArtifacts(authUserId),
      getMemberUpdates(authUserId),
      getMemberFoundationRequirements(authUserId),
      foundationRowsPromise,
      memberSinceRowsPromise,
      getMemberRecord(authUserId),
      getMemberBadges(identity.memberId),
    ]);
  if (!profile || !circle || !experiences || !artifacts || !updates) return null;
  const foundationRow = foundationRows[0] ?? {
    completed_units: 0,
    progress_percent: 0,
    total_units: 22,
  };
  const foundations: FoundationSummary = {
    progressPercent: Number(foundationRow.progress_percent),
    requirements: {
      activeCircle: {
        completed: circle.circle?.status === "active",
        name: circle.circle?.name ?? null,
      },
      futureLetter: requirements.futureLetter,
      moments: {
        completed: Number(foundationRow.completed_units),
        total: Number(foundationRow.total_units || 22),
      },
      timeline: requirements.timeline,
    },
    state: foundationSummaryAllowed ? identity.foundationsState : "not_started",
  };
  const suppressPrivateHighlights =
    access.mode === "entry" || access.mode === "limited" || access.mode === "suspended";
  const now = Date.now();
  const nextMeeting = suppressPrivateHighlights
    ? null
    : circle.meetings
        .filter((meeting) => new Date(meeting.endsAt ?? meeting.startsAt).getTime() >= now)
        .sort((a, b) => new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime())[0] ?? null;
  const nextExperience = suppressPrivateHighlights ? null : experiences.upcoming[0] ?? null;
  const firstArtifact = suppressPrivateHighlights ? null : artifacts.awards[0] ?? null;
  const visibleArtifacts = suppressPrivateHighlights ? [] : artifacts.awards;
  const visibleCircleMembers = suppressPrivateHighlights ? [] : circle.members;
  const visibleUpcomingExperiences = suppressPrivateHighlights ? [] : experiences.upcoming;
  const latestAnnouncement = suppressPrivateHighlights
    ? null
    : updates.items.find((item) => item.kind === "announcement") ?? null;

  let nextAction: MemberHomeSnapshot["nextAction"];
  if (access.mode === "entry") {
    nextAction = {
      body: "Complete the practical member record, exact agreement, and secure payment before the member rooms open.",
      href: "/my/join",
      kind: "onboarding",
      title: "Finish membership entry.",
    };
  } else if (identity.billingState === "attention_required" && identity.membershipFunding !== "operator" && identity.membershipFunding !== "complimentary") {
    nextAction = {
      body: "Restore the membership billing record before returning to the active rooms.",
      href: "/my/account",
      kind: "billing",
      title: "Billing needs attention.",
    };
  } else if (access.mode === "limited") {
    nextAction = {
      body: access.reason ?? "Review the membership record before returning to member rooms.",
      href: "/my/account",
      kind: "billing",
      title: "Membership access is limited.",
    };
  } else if (!requirements.timeline.completed) {
    nextAction = {
      body: "Share a thought, photo, or moment on your public Timeline. Optional prompts help you go deeper, and drafts stay private until you post.",
      href: "/my/timeline",
      kind: "timeline",
      title: "Add to your Timeline.",
    };
  } else if (identity.foundationsState !== "completed") {
    nextAction = {
      body: requirements.futureLetter.completed
        ? "Continue from the place you last left it. Completion still waits for an active Circle."
        : "Continue the shared beginning. Your Future Letter remains private; Ruined saves only its completion.",
      href: "/my/foundations",
      kind: "foundations",
      title: identity.foundationsState === "not_started" ? "Begin Foundations." : "Continue Foundations.",
    };
  } else if (!circle.circle) {
    nextAction = {
      body: "Your work is ready. Ruined is still forming the immediate group around it.",
      href: "/my/circle",
      kind: "circle",
      title: "Your Circle is being formed.",
    };
  } else if (firstArtifact?.inputRequired) {
    nextAction = {
      body: "An earned artifact is waiting for the practical details required to make it physical.",
      href: "/my/artifacts",
      kind: "artifact",
      title: "Complete the artifact record.",
    };
  } else if (updates.unreadCount > 0) {
    nextAction = {
      body: "A personal notice or member announcement is waiting in Updates.",
      href: "/my/updates",
      kind: "updates",
      title: "Read what changed.",
    };
  } else if (nextExperience) {
    nextAction = {
      body: nextExperience.summary ?? "The next member experience is ready to enter.",
      href: nextExperience.detailHref,
      kind: "experience",
      title: nextExperience.title,
    };
  } else {
    nextAction = {
      body: "Return to the people closest to the work, or open the member library when something earns a return.",
      href: "/my/circle",
      kind: "circle",
      title: "Stay close to the work.",
    };
  }

  return {
    access,
    announcement: latestAnnouncement
      ? {
          body: latestAnnouncement.body,
          href: latestAnnouncement.href,
          id: latestAnnouncement.id,
          publishedAt: latestAnnouncement.publishedAt,
          title: latestAnnouncement.title,
        }
      : null,
    artifact: firstArtifact,
    artifacts: visibleArtifacts,
    avatarUrl: profile.directory.avatarUrl,
    badges,
    blockName: suppressPrivateHighlights ? null : circle.block?.name ?? null,
    circleMembers: visibleCircleMembers,
    circleName: suppressPrivateHighlights ? null : circle.circle?.name ?? null,
    displayName: profile.directory.displayName,
    foundations,
    identity,
    memberNumber: memberSinceRows[0]?.member_number ?? null,
    memberSince: toIso(memberSinceRows[0]?.member_since),
    nextAction,
    nextExperience,
    nextMeeting,
    profile: {
      bio: profile.directory.bio,
      buildingNow: profile.directory.buildingNow,
      directoryStatus: profile.preferences.directoryStatus,
      displayName: profile.directory.displayName,
      fullName: profile.directory.fullName,
      location: profile.directory.location,
      memberTag: profile.directory.memberTag,
      preferredName: profile.directory.preferredName?.trim() || null,
      timezone: profile.directory.timezone,
    },
    record: suppressPrivateHighlights ? undefined : record,
    unreadUpdates: suppressPrivateHighlights ? 0 : updates.unreadCount,
    upcomingExperiences: visibleUpcomingExperiences,
  };
}

export async function readTimelineRecord(sql: postgres.Sql | postgres.TransactionSql, memberId: string) {
  // Entries and revision share one database snapshot. Immutable version IDs
  // advance for edits and deletions too, including an empty -> populated ->
  // empty Timeline, so a stale tab cannot overwrite newer work.
  const rows = await sql<Array<{
    details: string | null;
    meaning: string | null;
    belief: string | null;
    present_impact: string | null;
    perspective: string | null;
    entry_month: number | null;
    entry_year: number;
    id: string | null;
    position: number;
    revision: string;
    title: string;
  }>>`
    with timeline_revision as (
      select coalesce(max(id), 0)::text as revision
      from member_journal_entry_versions
      where member_id = ${memberId}::uuid
    )
    select entry.id, entry.event_year as entry_year, entry.event_month as entry_month,
      coalesce(entry.title, case entry.kind when 'images' then 'A photograph' when 'video' then 'A video' else 'An untitled moment' end) as title,
      entry.body as details, entry.foundations_meaning as meaning,
      entry.foundations_belief as belief, entry.foundations_present_impact as present_impact,
      entry.foundations_perspective as perspective, entry.timeline_position as position,
      timeline_revision.revision
    from timeline_revision
    left join member_journal_entries entry
      on entry.member_id = ${memberId}::uuid and entry.deleted_at is null and entry.include_on_timeline and entry.visibility = 'private'
    order by entry.event_year, coalesce(entry.event_month, 13), coalesce(entry.event_day, 32), entry.timeline_position, entry.created_at, entry.id
  `;
  return {
    entries: rows.flatMap((row) => row.id ? [{
      details: row.details, meaning: row.meaning, belief: row.belief, presentImpact: row.present_impact,
      perspective: row.perspective, id: row.id, position: row.position,
      title: row.title, year: row.entry_year, month: row.entry_month,
    }] : []),
    revision: rows[0]?.revision ?? "0",
  };
}

export async function getMemberTimeline(
  authUserId: string,
): Promise<MemberTimelineSnapshot | null> {
  const identity = await requireMemberIdentity(authUserId);
  const access = deriveMemberAccessPolicy(identity, identity.cancellationEffectiveAt);
  if (!memberCan(access, "foundations.write") && !memberCan(access, "foundations.revisit")) {
    throw new MembershipAccessDeniedError();
  }
  const [requirements, record] = await Promise.all([
    getMemberFoundationRequirements(authUserId),
    readTimelineRecord(getApplicationDatabase(), identity.memberId),
  ]);
  return {
    access,
    completedAt: requirements.timeline.completedAt,
    ...record,
  };
}

export type MemberTimelineInput = Array<{
  details: string | null;
  /** Omission preserves a stored reflection; null or an empty string clears it. */
  meaning?: string | null;
  belief?: string | null;
  presentImpact?: string | null;
  perspective?: string | null;
  id: string | null;
  month?: number | null;
  title: string;
  year: number;
}>;

export function validateTimelineInput(input: MemberTimelineInput) {
  if (!Array.isArray(input)) {
    throw new MembershipInputError("A valid list of Timeline entries is required.");
  }
  const seen = new Set<string>();
  return input.map((entry, index) => {
    if (entry.id !== null && !UUID.test(entry.id)) {
      throw new MembershipInputError("A Timeline entry identifier is not valid.");
    }
    if (entry.id && seen.has(entry.id)) {
      throw new MembershipInputError("A Timeline entry was included twice.");
    }
    if (entry.id) seen.add(entry.id);
    if (!Number.isInteger(entry.year) || entry.year < 1900 || entry.year > 2200) {
      throw new MembershipInputError("Use a four-digit year between 1900 and 2200.");
    }
    if (entry.month !== undefined && entry.month !== null
      && (!Number.isInteger(entry.month) || entry.month < 1 || entry.month > 12)) {
      throw new MembershipInputError("Choose a month from January through December, or leave it blank.");
    }
    const title = cleanRequired(entry.title, "Timeline title", 200);
    const details = entry.details?.trim() || null;
    if (details && details.length > (entry.id ? 20000 : 4000)) {
      throw new MembershipInputError("Timeline details must be 4,000 characters or fewer.");
    }
    if (entry.meaning !== undefined && entry.meaning !== null && typeof entry.meaning !== "string") {
      throw new MembershipInputError("Timeline meaning must be text.");
    }
    const meaning = entry.meaning === undefined ? undefined : entry.meaning?.trim() || null;
    if (meaning && meaning.length > 4000) {
      throw new MembershipInputError("Timeline meaning must be 4,000 characters or fewer.");
    }
    if (entry.belief !== undefined && entry.belief !== null && typeof entry.belief !== "string") {
      throw new MembershipInputError("Timeline belief must be text.");
    }
    const belief = entry.belief === undefined ? undefined : entry.belief?.trim() || null;
    if (belief && belief.length > 4000) {
      throw new MembershipInputError("Timeline belief must be 4,000 characters or fewer.");
    }
    if (entry.presentImpact !== undefined && entry.presentImpact !== null && typeof entry.presentImpact !== "string") {
      throw new MembershipInputError("Timeline present impact must be text.");
    }
    const presentImpact = entry.presentImpact === undefined ? undefined : entry.presentImpact?.trim() || null;
    if (presentImpact && presentImpact.length > 4000) {
      throw new MembershipInputError("Timeline present impact must be 4,000 characters or fewer.");
    }
    if (entry.perspective !== undefined && entry.perspective !== null && typeof entry.perspective !== "string") {
      throw new MembershipInputError("Timeline perspective must be text.");
    }
    const perspective = entry.perspective === undefined ? undefined : entry.perspective?.trim() || null;
    if (perspective && perspective.length > 4000) {
      throw new MembershipInputError("Timeline perspective must be 4,000 characters or fewer.");
    }
    return { details, meaning, belief, presentImpact, perspective, id: entry.id, month: entry.month, position: index + 1, title, year: entry.year };
  });
}

export async function requireLockedMemberWriteAccess(tx: postgres.TransactionSql, identity: MemberIdentity, capability: "profile.write" | "foundations.write" = "foundations.write") {
  // Recheck after waiting for the writer lock. Funding can be revoked while a
  // request is in flight; an earlier page/identity read is not authorization.
  await tx`select private.ruined_lock_member_complimentary_funding(${identity.memberId}::uuid)`;
  await tx`select id from ruined_members where id = ${identity.memberId}::uuid for update`;
  await tx`select member_id from member_lifecycle where member_id = ${identity.memberId}::uuid for update`;
  const rows = await tx<Array<IdentityRow>>`
    select account.auth_user_id, member.id as member_id, member.person_id,
      member.email, lifecycle.account_state, lifecycle.billing_state,
      private.ruined_member_has_operator_funding(member.id) as operator_funded,
      not private.ruined_member_profile_released(member.id) as registration_held,
      private.ruined_member_shared_billing_state(member.id) as shared_billing_state,
      private.ruined_member_has_complimentary_funding(member.id) as complimentary_funded,
      lifecycle.program_state, lifecycle.foundations_state,
      lifecycle.administrative_onboarding_state, lifecycle.standing_state,
      lifecycle.cancellation_effective_at
    from ruined_members member
    join people person on person.id = member.person_id and person.status = 'active'
    join platform_users account on account.member_id = member.id
      and account.person_id = member.person_id and account.status = 'active'
    join platform_role_grants member_grant on member_grant.auth_user_id = account.auth_user_id
      and member_grant.role_slug = 'member' and member_grant.revoked_at is null
    join member_lifecycle lifecycle on lifecycle.member_id = member.id
    where member.id = ${identity.memberId}::uuid
      and account.auth_user_id = ${identity.authUserId}::uuid
    limit 1
    for share of person, account, member_grant
  `;
  const row = rows[0];
  if (!row || !memberCan(deriveMemberAccessPolicy(identityFromRow(row)), capability)) {
    throw new MembershipAccessDeniedError();
  }
  return identityFromRow(row);
}

type LegacyJournalRow = { id:string; kind:string; title:string|null; body:string|null; foundations_meaning:string|null; foundations_belief:string|null; foundations_present_impact:string|null; foundations_perspective:string|null; event_year:number; event_month:number|null; event_day:number|null; timeline_position:number };

export async function writeLegacyTimelineEntry(tx:postgres.TransactionSql,identity:MemberIdentity,entry:ReturnType<typeof validateTimelineInput>[number]) {
  if(entry.id) {
    const [current]=await tx<LegacyJournalRow[]>`select id,kind,title,body,foundations_meaning,foundations_belief,foundations_present_impact,foundations_perspective,event_year,event_month,event_day,timeline_position from member_journal_entries
      where id=${entry.id}::uuid and member_id=${identity.memberId}::uuid and include_on_timeline and deleted_at is null and visibility = 'private' for update`;
    if(!current) throw new MembershipConflictError("A Timeline entry changed. Reload before saving again.");
    const displayTitle=current.title ?? (current.kind==='images' ? 'A photograph' : current.kind==='video' ? 'A video' : 'An untitled moment');
    const nextTitle=entry.title===displayTitle ? current.title : entry.title;
    const nextMonth=entry.month===undefined ? current.event_month : entry.month;
    const nextMeaning=entry.meaning===undefined ? current.foundations_meaning : entry.meaning;
    const nextBelief=entry.belief===undefined ? current.foundations_belief : entry.belief;
    const nextPresentImpact=entry.presentImpact===undefined ? current.foundations_present_impact : entry.presentImpact;
    const nextPerspective=entry.perspective===undefined ? current.foundations_perspective : entry.perspective;
    // An unchanged legacy form may normalize whitespace before sending. Keep
    // the exact canonical body when only its separate meaning is being edited.
    const nextDetails=entry.details===(current.body?.trim()||null) ? current.body : entry.details;
    // Legacy editors cannot represent a day or a long journal body. An
    // unchanged value is safe; an attempted replacement must use Journal.
    if((current.event_day!==null && (entry.year!==current.event_year || nextMonth!==current.event_month))
      || ((current.body?.length ?? 0)>4000 && nextDetails!==current.body)
      || ((nextDetails?.length ?? 0)>4000 && nextDetails!==current.body)) {
      throw new MembershipConflictError("This moment has more detail in Journal. Open it there to edit without losing anything.");
    }
    await tx`update member_journal_entries set event_year=${entry.year},event_month=${nextMonth},title=${nextTitle},body=${nextDetails},foundations_meaning=${nextMeaning},foundations_belief=${nextBelief},foundations_present_impact=${nextPresentImpact},foundations_perspective=${nextPerspective},updated_by_auth_user_id=${identity.authUserId}::uuid
      where id=${entry.id}::uuid and member_id=${identity.memberId}::uuid and deleted_at is null and include_on_timeline and visibility = 'private'
        and (event_year is distinct from ${entry.year} or event_month is distinct from ${nextMonth}::integer
          or title is distinct from ${nextTitle} or body is distinct from ${nextDetails} or foundations_meaning is distinct from ${nextMeaning}
          or foundations_belief is distinct from ${nextBelief} or foundations_present_impact is distinct from ${nextPresentImpact} or foundations_perspective is distinct from ${nextPerspective})`;
    return entry.id;
  }
  const [created]=await tx<{id:string}[]>`insert into member_journal_entries(member_id,kind,title,body,foundations_meaning,foundations_belief,foundations_present_impact,foundations_perspective,event_year,event_month,include_on_timeline,timeline_position,updated_by_auth_user_id)
    select ${identity.memberId}::uuid,'text',${entry.title},${entry.details},${entry.meaning??null},${entry.belief??null},${entry.presentImpact??null},${entry.perspective??null},${entry.year},${entry.month??null},true,
      coalesce(max(timeline_position),0)+1,${identity.authUserId}::uuid from member_journal_entries where member_id=${identity.memberId}::uuid returning id`;
  return created!.id;
}

async function writeLegacyTimeline(authUserId:string, expectedRevision:string, mutation:{entries:MemberTimelineInput}|{entry:MemberTimelineInput[number]}|{id:string}):Promise<MemberTimelineSnapshot> {
  const identity=await requireMemberIdentity(authUserId);
  const access=deriveMemberAccessPolicy(identity,identity.cancellationEffectiveAt);
  if(!memberCan(access,"foundations.write")) throw new MembershipAccessDeniedError();
  if(typeof expectedRevision!=="string" || !/^\d{1,20}$/.test(expectedRevision)) throw new MembershipConflictError("Load the latest saved events before saving. Your draft has not been changed.");
  const entries='entries' in mutation ? validateTimelineInput(mutation.entries) : 'entry' in mutation ? validateTimelineInput([mutation.entry]) : [];
  if('id' in mutation && (typeof mutation.id!=="string" || !UUID.test(mutation.id))) throw new MembershipInputError("A Timeline entry identifier is not valid.");
  const requirements=await getMemberFoundationRequirements(authUserId);
  const record=await getApplicationDatabase().begin(async tx=>{
    await tx`select pg_advisory_xact_lock(hashtext(${identity.memberId}),45)`;
    await requireLockedMemberWriteAccess(tx,identity);
    await tx`select set_config('app.journal_actor_auth_user_id',${authUserId},true)`;
    const current=await readTimelineRecord(tx,identity.memberId);
    if(current.revision!==expectedRevision) throw new MembershipConflictError("Your Timeline changed in another tab. Your draft is still here. Load the latest saved events before trying again.");
    const currentIds=new Set(current.entries.map(entry=>entry.id));
    if('id' in mutation && !currentIds.has(mutation.id)) throw new MembershipConflictError("A Timeline entry changed. Reload before saving again.");
    const retained=new Set<string>();
    for(const entry of entries) retained.add(await writeLegacyTimelineEntry(tx,identity,entry));
    const removed='id' in mutation ? [mutation.id] : 'entries' in mutation ? [...currentIds].filter(id=>!retained.has(id)) : [];
    // Removing a legacy Timeline item only removes its milestone marker. Its
    // canonical journal content, date, media and append-only history remain.
    for(const id of removed) await tx`update member_journal_entries set include_on_timeline=false,updated_by_auth_user_id=${authUserId}::uuid
      where id=${id}::uuid and member_id=${identity.memberId}::uuid and deleted_at is null and include_on_timeline and visibility = 'private'`;
    return readTimelineRecord(tx,identity.memberId);
  });
  return {access,completedAt:requirements.timeline.completedAt,...record};
}
export function saveMemberTimeline(authUserId:string,input:MemberTimelineInput,expectedRevision:string) {
  return writeLegacyTimeline(authUserId,expectedRevision,{entries:input});
}
export function upsertMemberTimelineEntry(authUserId:string,entry:MemberTimelineInput[number],expectedRevision:string) {
  return writeLegacyTimeline(authUserId,expectedRevision,{entry});
}
export function deleteMemberTimelineEntry(authUserId:string,id:string,expectedRevision:string) {
  return writeLegacyTimeline(authUserId,expectedRevision,{id});
}

export async function completeMemberFoundationRequirement(
  authUserId: string,
  requirement: "future_letter" | "timeline",
): Promise<MemberFoundationRequirements> {
  if (requirement === "future_letter") await requireFoundationsAvailableToMember(authUserId);
  const identity = await requireMemberIdentity(authUserId);
  const access = deriveMemberAccessPolicy(identity, identity.cancellationEffectiveAt);
  if (!memberCan(access, "foundations.write")) throw new MembershipAccessDeniedError();
  const sql = getApplicationDatabase();
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext(${identity.memberId}), 46)`;
    const lockedIdentity = await requireLockedMemberWriteAccess(tx, identity);
    if (requirement === "future_letter" && !isFoundationsLaunched() && lockedIdentity.membershipFunding !== "operator") {
      throw new FoundationsNotLaunchedError();
    }
    const enrollmentRows = await tx<Array<{ id: string }>>`
      select id
      from foundation_enrollments
      where member_id = ${identity.memberId}::uuid
        and status in ('not_started', 'in_progress', 'paused')
      order by enrolled_at desc
      limit 1
      for update
    `;
    const enrollment = enrollmentRows[0];
    if (!enrollment) {
      throw new MembershipConflictError("Begin Foundations before completing this requirement.");
    }
    const existingRows = await tx<Array<{ id: string }>>`
      select completion.id
      from member_foundation_requirement_completions completion
      where completion.foundation_enrollment_id = ${enrollment.id}::uuid
        and completion.member_id = ${identity.memberId}::uuid
        and completion.requirement_slug = ${requirement}
        and completion.state = 'completed'
        and not exists (
          select 1
          from member_foundation_requirement_completions revocation
          where revocation.supersedes_completion_id = completion.id
            and revocation.state = 'revoked'
        )
      order by completion.completion_version desc
      limit 1
    `;
    if (existingRows[0]) return;
    const versionRows = await tx<Array<{ next_version: number }>>`
      select coalesce(max(completion_version), 0)::int + 1 as next_version
      from member_foundation_requirement_completions
      where foundation_enrollment_id = ${enrollment.id}::uuid
        and requirement_slug = ${requirement}
    `;
    const completionVersion = versionRows[0]?.next_version ?? 1;
    const evidence =
      requirement === "future_letter"
        ? { interaction: "member_confirmed_completion" }
        : { interaction: "member_confirmed_timeline" };
    await tx`
      insert into member_foundation_requirement_completions (
        member_id,
        foundation_enrollment_id,
        requirement_slug,
        completion_version,
        completed_by_auth_user_id,
        source,
        evidence,
        dedupe_key
      ) values (
        ${identity.memberId}::uuid,
        ${enrollment.id}::uuid,
        ${requirement},
        ${completionVersion},
        ${authUserId}::uuid,
        'member',
        ${tx.json(evidence)}::jsonb,
        ${`foundation-requirement:${enrollment.id}:${requirement}:v${completionVersion}`}
      )
    `;
  });
  return getMemberFoundationRequirements(authUserId);
}

function artifactStateFromStatus(
  awardStatus: string,
  jobStatus: string | null,
): MemberArtifactsSnapshot["awards"][number]["artifactState"] {
  if (awardStatus === "fulfilled" || jobStatus === "fulfilled") return "fulfilled";
  if (
    awardStatus === "in_fulfillment" ||
    ["ready_for_production", "in_production", "review", "ready"].includes(jobStatus ?? "")
  ) {
    return "in_production";
  }
  return "collecting";
}

function safeExternalUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

export async function getMemberArtifacts(
  authUserId: string,
): Promise<MemberArtifactsSnapshot | null> {
  const identity = await requireMemberIdentity(authUserId);
  const access = deriveMemberAccessPolicy(identity, identity.cancellationEffectiveAt);
  if (!memberCan(access, "artifacts.read")) return { access, awards: [] };
  const sql = getApplicationDatabase();
  const rows = await sql<
    Array<{
      acquisition_type: "earned" | "gifted" | "purchased";
      award_id: string;
      award_name: string;
      award_reason: string | null;
      award_status: string;
      awarded_at: Date | string;
      completed_at: Date | string | null;
      job_status: string | null;
      production_snapshot: Record<string, unknown> | null;
      production_specification: Record<string, unknown> | null;
      shipment_delivered_at: Date | string | null;
      shipment_tracking_url: string | null;
      template_description: string | null;
    }>
  >`
    select
      award.acquisition_type,
      award.id as award_id,
      award.award_name,
      award.award_reason,
      award.status as award_status,
      award.awarded_at,
      job.status as job_status,
      job.production_snapshot,
      job.completed_at,
      shipment.delivered_at as shipment_delivered_at,
      shipment.tracking_url as shipment_tracking_url,
      template.description as template_description,
      template_version.production_specification
    from artifact_awards award
    left join artifact_jobs job on job.artifact_award_id = award.id
    left join artifact_template_versions template_version
      on template_version.id = award.artifact_template_version_id
    left join artifact_templates template
      on template.id = template_version.artifact_template_id
    left join lateral (
      select fulfillment.tracking_url, fulfillment.delivered_at
      from artifact_fulfillment_shipments fulfillment
      where fulfillment.artifact_job_id = job.id
        and fulfillment.status <> 'cancelled'
      order by fulfillment.created_at desc
      limit 1
    ) shipment on true
    where award.member_id = ${identity.memberId}::uuid
      and award.person_id = ${identity.personId}::uuid
      and award.status <> 'revoked'
    order by award.awarded_at desc
  `;
  return {
    access,
    awards: rows.map((row) => ({
      acquisitionType: row.acquisition_type,
      artifactState: artifactStateFromStatus(row.award_status, row.job_status),
      awardId: row.award_id,
      description: row.template_description,
      earnedAt: toIso(row.awarded_at)!,
      earnedReason: row.award_reason ?? "Ruined artifact award",
      fulfilledAt: toIso(row.completed_at ?? row.shipment_delivered_at),
      imageUrl: null,
      inputRequired: row.job_status === "collecting",
      name: row.award_name,
      product: shopifyArtifactProductFromSpecification(row.production_specification),
      trackingUrl: safeExternalUrl(row.shipment_tracking_url)
        ?? safeExternalUrl(row.production_snapshot?.tracking_url),
    })),
  };
}

export async function getMemberUpdates(
  authUserId: string,
): Promise<MemberUpdatesSnapshot | null> {
  const identity = await requireMemberIdentity(authUserId);
  const access = deriveMemberAccessPolicy(identity, identity.cancellationEffectiveAt);
  if (!memberCan(access, "updates.read")) {
    return { access, items: [], unreadCount: 0 };
  }
  const sql = getApplicationDatabase();
  const rows = await sql<
    Array<{
      action_label: string | null;
      body: string;
      href: string | null;
      id: string;
      kind: MemberUpdateItem["kind"];
      published_at: Date | string;
      read_at: Date | string | null;
      title: string;
      unread_count: number | string;
    }>
  >`
    with eligible_member as (
      select member.id
      from platform_users account
      join ruined_members member on member.person_id = account.person_id
        and (account.member_id is null or account.member_id = member.id)
        and member.deleted_at is null
      join people person on person.id = member.person_id and person.status = 'active'
      join member_lifecycle lifecycle on lifecycle.member_id = member.id and lifecycle.account_state = 'active'
      where account.auth_user_id = ${authUserId}::uuid
        and account.status = 'active'
        and member.id = ${identity.memberId}::uuid
        and member.person_id = ${identity.personId}::uuid
        and exists (
          select 1 from platform_role_grants member_grant
          where member_grant.auth_user_id = account.auth_user_id
            and member_grant.role_slug = 'member' and member_grant.revoked_at is null
        )
    ), membership_scope as (
      select
        array_remove(array_agg(distinct member_assignment.circle_id), null) as circle_ids,
        array_remove(array_agg(distinct block_assignment.block_id), null) as block_ids,
        lifecycle.current_progression_level_slug
      from member_lifecycle lifecycle
      join eligible_member owner on owner.id = lifecycle.member_id
      left join circle_member_assignments member_assignment
        on member_assignment.member_id = lifecycle.member_id
        and private.ruined_circle_seat_is_revealed(lifecycle.member_id, member_assignment.circle_id)
        and member_assignment.ended_at is null
      left join block_circle_assignments block_assignment
        on block_assignment.circle_id = member_assignment.circle_id
        and block_assignment.ended_at is null
      where lifecycle.member_id = ${identity.memberId}::uuid
      group by lifecycle.current_progression_level_slug
    ), update_rows as (
      select
        notification.id::text as id,
        'notification'::text as kind,
        notification.title_snapshot as title,
        notification.body_snapshot as body,
        notification.action_label_snapshot as action_label,
        notification.action_url_snapshot as href,
        notification.created_at as published_at,
        notification.read_at
      from member_notifications notification
      join eligible_member owner on owner.id = notification.member_id
      cross join membership_scope scope
      left join operator_notification_dispatches dispatch on dispatch.id = notification.operator_dispatch_id
      where notification.member_id = ${identity.memberId}::uuid
        and notification.person_id = ${identity.personId}::uuid
        and notification.channel = 'in_app'
        and (notification.notification_type <> 'circle' or ${memberCircleIsRevealed(identity)})
        and (dispatch.target_type is null or dispatch.target_type not in ('circle','block')
          or (dispatch.target_type='circle' and dispatch.target_id=any(scope.circle_ids))
          or (dispatch.target_type='block' and dispatch.target_id=any(scope.block_ids)))
        and (notification.announcement_id is null or exists (
          select 1 from member_announcement_targets target where target.announcement_id = notification.announcement_id
            and (target.target_type='all_active_members' or (target.target_type='member' and target.member_id = ${identity.memberId}::uuid)
              or (target.target_type='circle' and target.circle_id=any(scope.circle_ids))
              or (target.target_type='block' and target.block_id=any(scope.block_ids))
              or (target.target_type='progression' and target.progression_level_slug=scope.current_progression_level_slug))
        ))
        and notification.status = 'delivered'
        and notification.scheduled_for <= statement_timestamp()
        and notification.dismissed_at is null
      union all
      select
        announcement.id::text as id,
        'announcement'::text as kind,
        announcement.title,
        announcement.body_text as body,
        announcement.action_label,
        announcement.action_url as href,
        announcement.published_at,
        null::timestamptz as read_at
      from member_announcements announcement
      cross join membership_scope scope
      where announcement.status = 'published'
        and announcement.published_at <= statement_timestamp()
        and not exists (
          select 1
          from member_notifications notification
          where notification.announcement_id = announcement.id
            and notification.member_id = ${identity.memberId}::uuid
            and notification.channel = 'in_app'
        )
        and exists (
          select 1
          from member_announcement_targets target
          where target.announcement_id = announcement.id
            and (
              target.target_type = 'all_active_members'
              or (target.target_type = 'member' and target.member_id = ${identity.memberId}::uuid)
              or (target.target_type = 'circle' and target.circle_id = any(scope.circle_ids))
              or (target.target_type = 'block' and target.block_id = any(scope.block_ids))
              or (
                target.target_type = 'progression'
                and target.progression_level_slug = scope.current_progression_level_slug
              )
            )
        )
    )
    select id, kind, title, body, action_label, href, published_at, read_at,
      count(*) filter (where kind = 'notification' and read_at is null) over () as unread_count
    from update_rows
    order by published_at desc, id desc
    limit 100
  `;
  const items = rows.map((row) => ({
    actionLabel: row.action_label,
    body: row.body,
    href: row.href,
    id: row.id,
    kind: row.kind,
    publishedAt: toIso(row.published_at)!,
    readAt: toIso(row.read_at),
    title: row.title,
  }));
  return {
    access,
    items,
    unreadCount: Number(rows[0]?.unread_count ?? 0),
  };
}

export async function markMemberNotificationRead(
  authUserId: string,
  notificationId: string,
): Promise<void> {
  if (!UUID.test(notificationId)) throw new MembershipInputError("That update is not valid.");
  const identity = await requireMemberIdentity(authUserId);
  requireMemberCapability(identity, "updates.read");
  const sql = getApplicationDatabase();
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext(${notificationId}), 47)`;
    const updatedRows = await tx<Array<{ read_at: Date | string }>>`
      update member_notifications
      set read_at = coalesce(read_at, statement_timestamp()),
          updated_at = statement_timestamp()
      where id = ${notificationId}::uuid
        and member_id = ${identity.memberId}::uuid
        and person_id = ${identity.personId}::uuid
        and channel = 'in_app'
        and status not in ('failed', 'cancelled')
      returning read_at
    `;
    if (!updatedRows[0]) throw new MembershipAccessDeniedError();
    await tx`
      insert into member_notification_events (
        notification_id,
        event_type,
        actor_auth_user_id,
        evidence,
        dedupe_key
      ) values (
        ${notificationId}::uuid,
        'read',
        ${authUserId}::uuid,
        '{"source":"my_ruined"}'::jsonb,
        ${`notification-read:${notificationId}`}
      )
      on conflict (dedupe_key) do nothing
    `;
  });
}
