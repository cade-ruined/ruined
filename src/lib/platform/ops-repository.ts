import { enrollNewMemberRegistration } from "@/lib/membership/registration-repository";
import "server-only";

import { randomUUID } from "node:crypto";

import type postgres from "postgres";

import {
  ensurePersonForEmail,
  PersonIdentityConflictError,
} from "@/lib/identity/repository";
import {
  markCalendarAudiencesPendingForBlock,
  markCalendarAudiencesPendingForCircle,
} from "@/lib/platform/calendar-audience-invalidation";
import type { OperatorMemberSummary } from "@/lib/platform/model";
import { getBillingDatabase } from "@/lib/stripe/database";
import { isPlausibleEmail, normalizeEmail } from "@/lib/stripe/membership-state";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_EMAIL_LENGTH = 254;
const MAX_BLOCK_NAME_LENGTH = 80;
const MAX_CIRCLE_NAME_LENGTH = 80;

export type OpsRepositoryErrorCode =
  | "conflict"
  | "forbidden"
  | "invalid_request"
  | "not_found";

export class OpsRepositoryError extends Error {
  constructor(
    readonly code: OpsRepositoryErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "OpsRepositoryError";
  }
}

export type OpsInvitationResult = {
  email: string;
  expiresAt: string;
  id: string;
  reissued: boolean;
};

export type OpsInvitationRevocationResult = {
  email: string;
  revoked: number;
};

export type OpsCircleSummary = {
  story?: string | null;
  activeMembers: number;
  blockId: string | null;
  blockName: string | null;
  blockStatus: OpsBlockStatus | null;
  capacity: number;
  id: string;
  name: string;
  resources: OpsCircleResourceAssignment[];
  shaper: OpsCircleShaperAssignment | null;
  slug: string;
  status: "active" | "archived" | "completed" | "forming" | "vacant";
};

export type OpsCircleShaperAssignment = {
  assignedAt: string;
  assignmentId: string;
  authUserId: string;
  name: string;
};

export type OpsCircleMemberAssignment = {
  assignmentKind?: "primary" | "affiliation";
  membershipFunding?: "self" | "operator" | "complimentary" | "couple";
  administrativeOnboardingState?: "completed" | "in_progress" | "not_started";
  standingState?: string;
  cancellationEffectiveAt?: string | null;
  accountState: OperatorMemberSummary["accountState"] | null;
  assignedAt: string;
  assignmentId: string;
  billingState: OperatorMemberSummary["billingState"] | null;
  circleId: string;
  email: string;
  memberId: string;
  name: string;
  programState: OperatorMemberSummary["programState"] | null;
};

export type OpsShaperCandidate = {
  authUserId: string;
  name: string;
};

export type OpsCircleShaperMemberCandidate = {
  memberId: string;
  circleId: string;
  name: string;
  email: string;
  authUserId: string | null;
  requiresShaperAccess: boolean;
  unavailableReason: string | null;
};

export type OpsCircleResourceAssignment = {
  assignedAt: string;
  assignmentId: string;
  isPinned: boolean;
  resourceId: string;
  title: string;
  version: number;
  versionId: string;
};

export type OpsLearningResourceOption = {
  resourceId: string;
  title: string;
  version: number;
  versionId: string;
};

export type OpsCircleManagementOptions = {
  circleMembers?: OpsCircleShaperMemberCandidate[];
  resources: OpsLearningResourceOption[];
  shapers: OpsShaperCandidate[];
};

export type OpsBlockStatus = "active" | "archived" | "completed" | "forming";

export type OpsBlockCircleSummary = {
  id: string;
  name: string;
  status: OpsCircleSummary["status"];
};

export type OpsBlockSummary = {
  currentCircles: number;
  circles: OpsBlockCircleSummary[];
  id: string;
  name: string;
  slug: string;
  status: OpsBlockStatus;
};

export type OpsBlockActivationResult = OpsBlockSummary & {
  activated: boolean;
};

export type OpsBlockCircleAssignmentResult = {
  assignedAt: string;
  blockId: string;
  circleId: string;
  created: boolean;
  id: string;
};

export type OpsBlockCircleAssignmentEndResult = {
  blockId: string;
  blockStatus: OpsBlockStatus;
  circleId: string;
  endedAt: string;
  id: string;
};

export type OpsCircleAssignmentResult = {
  assignedAt: string;
  circleId: string;
  created: boolean;
  id: string;
  memberId: string;
};

export type OpsCircleAssignmentEndResult = {
  blockId: string | null;
  blockStatus: OpsBlockStatus | null;
  circleId: string;
  circleStatus: OpsCircleSummary["status"];
  endedAt: string;
  id: string;
  memberId: string;
};

export type OpsCircleTransferResult = {
  assignedAt: string;
  circleId: string;
  fromBlockId: string | null;
  fromBlockStatus: OpsBlockStatus | null;
  fromCircleId: string;
  fromCircleStatus: OpsCircleSummary["status"];
  id: string;
  memberId: string;
  previousAssignmentId: string;
};

export type OpsCircleActivationResult = OpsCircleSummary & {
  activated: boolean;
};

export async function requireOpsAdmin(
  tx: postgres.TransactionSql,
  actorAuthUserId: string,
): Promise<void> {
  const authorizedRows = await tx<Array<{ auth_user_id: string }>>`
    select platform_user.auth_user_id
    from platform_users platform_user
    join platform_role_grants grant_row
      on grant_row.auth_user_id = platform_user.auth_user_id
    where platform_user.auth_user_id = ${actorAuthUserId}::uuid
      and platform_user.status = 'active'
      and grant_row.role_slug = 'ops_admin'
      and grant_row.revoked_at is null
    limit 1
    for update of platform_user, grant_row
  `;

  if (!authorizedRows[0]) {
    throw new OpsRepositoryError("forbidden", "Operations administrator access is required.");
  }
}

export async function writeOpsAudit(
  tx: postgres.TransactionSql,
  input: {
    action: string;
    actorAuthUserId: string;
    after?: postgres.JSONValue;
    before?: postgres.JSONValue;
    reason?: string;
    subjectId: string;
    subjectType: string;
  },
): Promise<void> {
  const before = input.before === undefined ? null : tx.json(input.before);
  const after = input.after === undefined ? null : tx.json(input.after);
  await tx`
    insert into operator_audit_events (
      actor_auth_user_id,
      action,
      subject_type,
      subject_id,
      reason,
      before_snapshot,
      after_snapshot,
      metadata,
      dedupe_key
    ) values (
      ${input.actorAuthUserId}::uuid,
      ${input.action},
      ${input.subjectType},
      ${input.subjectId},
      ${input.reason ?? null},
      ${before},
      ${after},
      '{}'::jsonb,
      ${randomUUID()}
    )
  `;
}

function normalizedCircleName(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function entitySlug(name: string, fallback: "block" | "circle"): string {
  const stem = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);

  return `${stem || fallback}-${randomUUID().slice(0, 8)}`;
}

function circleSlug(name: string): string {
  return entitySlug(name, "circle");
}

function blockSlug(name: string): string {
  return entitySlug(name, "block");
}

export async function createOrReissueMemberInvitation({
  actorAuthUserId,
  email: emailValue,
  expectedInvitationId,
}: {
  actorAuthUserId: string;
  email: string;
  expectedInvitationId?: string;
}): Promise<OpsInvitationResult> {
  const email = normalizeEmail(emailValue);
  const sql = getBillingDatabase();
  return sql.begin(async (tx) => {
    await requireOpsAdmin(tx, actorAuthUserId);
    if (email.length > MAX_EMAIL_LENGTH || !isPlausibleEmail(email)) {
      throw new OpsRepositoryError("invalid_request", "Enter a valid email address.");
    }

    // Use the same email-scoped lock as passwordless identity claiming so an
    // invitation can never race the member record it authorizes.
    await tx`select pg_advisory_xact_lock(hashtext(${email}), 1)`;

    if (expectedInvitationId !== undefined) {
      if (!/^[1-9][0-9]*$/.test(expectedInvitationId)) throw new OpsRepositoryError("invalid_request", "Choose a valid joining allowance.");
      const expected = await tx<Array<{ id: string }>>`
        select id::text from passwordless_account_invites
        where id = ${expectedInvitationId}::bigint and email_normalized = ${email} and intended_user_type = 'member'
          and accepted_at is null and revoked_at is null for update
      `;
      if (!expected[0]) throw new OpsRepositoryError("conflict", "This joining allowance has changed. Refresh pending joining before renewing it.");
    }

    const identityRows = await tx<
      Array<{
        member_id: string | null;
        person_id: string | null;
        status: "active" | "disabled" | "invited" | "suspended";
      }>
    >`
      select member_id, person_id, status
      from platform_users
      where email_normalized = ${email}
      limit 1
      for update
    `;
    const identity = identityRows[0];
    if (identity?.status === "active" && identity.member_id) {
      throw new OpsRepositoryError("conflict", "That member already has active access.");
    }
    if (identity?.status === "suspended" || identity?.status === "disabled") {
      throw new OpsRepositoryError(
        "conflict",
        "That member needs account recovery, not a new invitation.",
      );
    }

    const memberRows = await tx<
      Array<{ id: string; membership_state: string; person_id: string | null }>
    >`
      select id, membership_state, person_id
      from ruined_members
      where email_normalized = ${email}
      limit 1
      for update
    `;
    let member = memberRows[0];

    if (identity?.person_id && member?.person_id && identity.person_id !== member.person_id) {
      throw new OpsRepositoryError(
        "conflict",
        "That email is linked to conflicting Ruined identities.",
      );
    }

    let personId: string;
    try {
      personId = await ensurePersonForEmail(tx, {
        email: emailValue,
        emailNormalized: email,
        preferredPersonId: identity?.person_id ?? member?.person_id,
        source: "membership",
        verified: identity?.status === "active",
      });
    } catch (error) {
      if (error instanceof PersonIdentityConflictError) {
        throw new OpsRepositoryError("conflict", error.message);
      }
      throw error;
    }

    if (!member) {
      const insertedRows = await tx<
        Array<{ id: string; membership_state: string; person_id: string }>
      >`
        insert into ruined_members (id, person_id, email, email_normalized)
        values (${randomUUID()}::uuid, ${personId}::uuid, ${emailValue.trim()}, ${email})
        returning id, membership_state, person_id
      `;
      member = insertedRows[0];
      if (member) await enrollNewMemberRegistration(tx, member.id);
    } else if (!member.person_id) {
      const updatedMembers = await tx<
        Array<{ id: string; membership_state: string; person_id: string }>
      >`
        update ruined_members
        set person_id = ${personId}::uuid, updated_at = statement_timestamp()
        where id = ${member.id}::uuid
          and person_id is null
        returning id, membership_state, person_id
      `;
      member = updatedMembers[0] ?? { ...member, person_id: personId };
    }
    if (!member) throw new Error("The invited member record could not be created.");
    if (identity?.member_id && identity.member_id !== member.id) {
      throw new OpsRepositoryError(
        "conflict",
        "That invited identity is linked to a different member record.",
      );
    }

    if (identity && !identity.person_id) {
      await tx`
        update platform_users
        set person_id = ${personId}::uuid, updated_at = statement_timestamp()
        where email_normalized = ${email}
          and person_id is null
      `;
    }

    await tx`
      insert into member_lifecycle (
        member_id,
        account_state,
        billing_state,
        program_state,
        admission_state,
        administrative_onboarding_state,
        standing_state
      ) values (
        ${member.id}::uuid,
        'invited',
        ${member.membership_state},
        'prospect',
        'invited',
        'in_progress',
        'pre_active'
      )
      on conflict (member_id) do update
      set
        admission_state = case
          when member_lifecycle.admission_state in ('interested', 'applied', 'invited')
            then 'invited'
          else member_lifecycle.admission_state
        end,
        administrative_onboarding_state = case
          when member_lifecycle.administrative_onboarding_state = 'not_started'
            then 'in_progress'
          else member_lifecycle.administrative_onboarding_state
        end,
        updated_at = statement_timestamp()
    `;

    await tx`
      insert into member_onboardings (
        member_id,
        state,
        form_version,
        requirements_snapshot,
        invited_at,
        started_at
      ) values (
        ${member.id}::uuid,
        'in_progress',
        'administrative-v1',
        jsonb_build_object(
          'legal_name', true,
          'preferred_name', true,
          'mobile', true,
          'birth_date_or_age_attestation', true,
          'shipping_address', true,
          'apparel_sizing', true,
          'profile_photo', 'progressive'
        ),
        statement_timestamp(),
        statement_timestamp()
      )
      on conflict (member_id) do update
      set
        state = case
          when member_onboardings.state = 'not_started' then 'in_progress'
          else member_onboardings.state
        end,
        invited_at = coalesce(member_onboardings.invited_at, excluded.invited_at),
        started_at = coalesce(member_onboardings.started_at, excluded.started_at),
        updated_at = statement_timestamp()
    `;

    const lifecycleRows = await tx<Array<{ account_state: string }>>`
      select account_state
      from member_lifecycle
      where member_id = ${member.id}::uuid
      for update
    `;
    const lifecycle = lifecycleRows[0];
    if (!lifecycle) throw new Error("The invited member lifecycle could not be created.");
    if (lifecycle.account_state === "suspended" || lifecycle.account_state === "closed") {
      throw new OpsRepositoryError("conflict", "That member account cannot be invited.");
    }

    const revokedRows = await tx<Array<{ id: string }>>`
      update passwordless_account_invites
      set
        revoked_at = statement_timestamp(),
        revoked_by_auth_user_id = ${actorAuthUserId}::uuid
      where email_normalized = ${email}
        and intended_user_type = 'member'
        and accepted_at is null
        and revoked_at is null
      returning id::text
    `;

    const invitationRows = await tx<
      Array<{
        email_normalized: string;
        expires_at: Date;
        id: string;
      }>
    >`
      insert into passwordless_account_invites (
        member_id,
        email_normalized,
        intended_user_type,
        invited_by_auth_user_id,
        invited_at,
        expires_at
      ) values (
        ${member.id}::uuid,
        ${email},
        'member',
        ${actorAuthUserId}::uuid,
        statement_timestamp(),
        statement_timestamp() + interval '7 days'
      )
      returning id::text, email_normalized, expires_at
    `;
    const invitation = invitationRows[0];
    if (!invitation) {
      throw new Error("The invitation audit record could not be created.");
    }

    if (expectedInvitationId) await writeOpsAudit(tx, {
      action: "member_invitation.reissued", actorAuthUserId, subjectId: invitation.id, subjectType: "member_invitation",
      before: { invitationId: expectedInvitationId }, after: { invitationId: invitation.id, email, expiresAt: invitation.expires_at.toISOString() },
    });

    return {
      email: invitation.email_normalized,
      expiresAt: invitation.expires_at.toISOString(),
      id: invitation.id,
      reissued: revokedRows.length > 0,
    };
  });
}

export async function revokeLiveMemberInvitations({
  actorAuthUserId,
  email: emailValue,
}: {
  actorAuthUserId: string;
  email: string;
}): Promise<OpsInvitationRevocationResult> {
  const email = normalizeEmail(emailValue);
  const sql = getBillingDatabase();
  return sql.begin(async (tx) => {
    await requireOpsAdmin(tx, actorAuthUserId);
    if (email.length > MAX_EMAIL_LENGTH || !isPlausibleEmail(email)) {
      throw new OpsRepositoryError("invalid_request", "Enter a valid email address.");
    }

    await tx`select pg_advisory_xact_lock(hashtext(${email}), 1)`;
    const revokedRows = await tx<Array<{ id: string }>>`
      update passwordless_account_invites
      set
        revoked_at = statement_timestamp(),
        revoked_by_auth_user_id = ${actorAuthUserId}::uuid
      where email_normalized = ${email}
        and intended_user_type = 'member'
        and accepted_at is null
        and revoked_at is null
        and (expires_at is null or expires_at > statement_timestamp())
      returning id::text
    `;
    if (revokedRows.length === 0) {
      throw new OpsRepositoryError("not_found", "No live invitation exists for that email.");
    }

    return { email, revoked: revokedRows.length };
  });
}

export type CircleAdminChoices = {
  foundersCircleId: string;
  initial: string;
  affiliations: { id: string; name: string }[];
  unplaced: { id: string; name: string }[];
};

export async function getCircleAdminChoices(actorAuthUserId: string): Promise<CircleAdminChoices> {
  const { FOUNDERS_CIRCLE_ID } = await import("./experience-member-access");
  return getBillingDatabase().begin(async tx => {
    await requireOpsAdmin(tx, actorAuthUserId);
    const [naming] = await tx`select chr(65 + next_index) as initial from private.circle_naming_sequence where singleton`;
    const people = await tx<Array<{id: string; name: string; affiliate: boolean; unplaced: boolean}>>`
      select m.id, coalesce(nullif(trim(p.preferred_name),''),nullif(trim(p.display_name),''),m.email) as name,
        private.ruined_circle_affiliation_eligible(m.id) as affiliate,
        l.administrative_onboarding_state='completed' and l.program_state in ('onboarding','active')
          and (l.standing_state='active' or (l.standing_state='cancellation_requested' and l.cancellation_effective_at>statement_timestamp()))
          and (private.ruined_member_has_complimentary_funding(m.id) or
            (coalesce(private.ruined_member_shared_billing_state(m.id),l.billing_state)='active' and m.membership_state='active'))
          and not exists(select 1 from circle_member_assignments a where a.member_id=m.id
            and a.assignment_kind='primary' and a.ended_at is null) as unplaced
      from ruined_members m join member_lifecycle l on l.member_id=m.id
      left join person_profiles p on p.person_id=m.person_id
      where m.deleted_at is null and l.account_state='active' order by name,m.id`;
    return { foundersCircleId: FOUNDERS_CIRCLE_ID, initial: naming.initial, affiliations: people.filter(p => p.affiliate).map(({id,name}) => ({id,name})),
      unplaced: people.filter(p => p.unplaced).map(({id,name}) => ({id,name})) };
  });
}

export async function createCircle({
  actorAuthUserId,
  name: nameValue,
}: {
  actorAuthUserId: string;
  name: string;
}): Promise<OpsCircleSummary> {
  const name = normalizedCircleName(nameValue);
  const sql = getBillingDatabase();
  return sql.begin(async (tx) => {
    await requireOpsAdmin(tx, actorAuthUserId);
    if (name.length < 2 || name.length > MAX_CIRCLE_NAME_LENGTH) {
      throw new OpsRepositoryError(
        "invalid_request",
        `Circle names must be between 2 and ${MAX_CIRCLE_NAME_LENGTH} characters.`,
      );
    }

    const [naming] = await tx`select chr(65 + next_index) as initial from private.circle_naming_sequence where singleton for update`;
    if (!name.toUpperCase().startsWith(naming.initial)) {
      throw new OpsRepositoryError("conflict", `The next Circle name must start with ${naming.initial}.`);
    }
    await tx`update private.circle_naming_sequence set next_index=(next_index+1)%26 where singleton`;

    const circleRows = await tx<
      Array<{
        capacity: number;
        id: string;
        name: string;
        slug: string;
        status: OpsCircleSummary["status"];
      }>
    >`
      insert into circles (id, name, slug)
      values (${randomUUID()}::uuid, ${name}, ${circleSlug(name)})
      returning id, name, slug, capacity, status
    `;
    const circle = circleRows[0];
    if (!circle) throw new Error("The Circle could not be created.");

    return {
      activeMembers: 0,
      blockId: null,
      blockName: null,
      blockStatus: null,
      capacity: Number(circle.capacity),
      id: circle.id,
      name: circle.name,
      resources: [],
      shaper: null,
      slug: circle.slug,
      status: circle.status,
    };
  });
}

export async function activateCircle({
  actorAuthUserId,
  circleId,
}: {
  actorAuthUserId: string;
  circleId: string;
}): Promise<OpsCircleActivationResult> {
  const sql = getBillingDatabase();
  return sql.begin(async (tx) => {
    await requireOpsAdmin(tx, actorAuthUserId);
    if (!UUID_PATTERN.test(circleId)) {
      throw new OpsRepositoryError("invalid_request", "Choose a valid Circle.");
    }

    const circleRows = await tx<
      Array<{
        capacity: number;
        block_id: string | null;
        block_name: string | null;
        block_status: OpsBlockStatus | null;
        id: string;
        name: string;
        slug: string;
        status: OpsCircleSummary["status"];
      }>
    >`
      select
        circle.id,
        circle.name,
        circle.slug,
        circle.capacity,
        circle.status,
        block_assignment.block_id,
        membership_block.name as block_name,
        membership_block.status as block_status
      from circles circle
      left join block_circle_assignments block_assignment
        on block_assignment.circle_id = circle.id
        and block_assignment.ended_at is null
      left join membership_blocks membership_block
        on membership_block.id = block_assignment.block_id
      where circle.id = ${circleId}::uuid
      limit 1
      for update of circle
    `;
    const circle = circleRows[0];
    if (!circle) {
      throw new OpsRepositoryError("not_found", "That Circle could not be found.");
    }

    const countRows = await tx<Array<{ active_members: number | string }>>`
      select count(*) as active_members
      from circle_member_assignments
      where circle_id = ${circleId}::uuid
        and ended_at is null
    `;
    const activeMembers = Number(countRows[0]?.active_members ?? 0);

    if (circle.status === "active") {
      return {
        activated: false,
        activeMembers,
        blockId: circle.block_id,
        blockName: circle.block_name,
        blockStatus: circle.block_status,
        capacity: Number(circle.capacity),
        id: circle.id,
        name: circle.name,
        resources: [],
        shaper: null,
        slug: circle.slug,
        status: circle.status,
      };
    }
    if (circle.status !== "forming") {
      throw new OpsRepositoryError(
        "conflict",
        "Only a forming Circle can be activated.",
      );
    }
    if (activeMembers < 1) {
      throw new OpsRepositoryError(
        "conflict",
        "Assign at least one eligible member before activating the Circle.",
      );
    }

    const activatedRows = await tx<Array<{ status: OpsCircleSummary["status"] }>>`
      update circles
      set
        status = 'active',
        starts_at = coalesce(starts_at, statement_timestamp()),
        activated_by_auth_user_id = ${actorAuthUserId}::uuid,
        updated_at = statement_timestamp()
      where id = ${circleId}::uuid
        and status = 'forming'
      returning status
    `;
    if (activatedRows[0]?.status !== "active") {
      throw new OpsRepositoryError("conflict", "That Circle could not be activated.");
    }

    return {
      activated: true,
      activeMembers,
      blockId: circle.block_id,
      blockName: circle.block_name,
      blockStatus: circle.block_status,
      capacity: Number(circle.capacity),
      id: circle.id,
      name: circle.name,
      resources: [],
      shaper: null,
      slug: circle.slug,
      status: "active",
    };
  });
}

export async function getOpsCircleMemberAssignments(
  actorAuthUserId: string,
): Promise<OpsCircleMemberAssignment[]> {
  if (!UUID_PATTERN.test(actorAuthUserId)) {
    throw new OpsRepositoryError("invalid_request", "A valid operator account is required.");
  }
  const sql = getBillingDatabase();
  return sql.begin("isolation level repeatable read read only", async (tx) => {
    // Use the same live account/role boundary as Circle mutations, without
    // their FOR UPDATE locks: loading a roster never changes account state.
    const authorizedRows = await tx<Array<{ auth_user_id: string }>>`
      select platform_user.auth_user_id
      from platform_users platform_user
      join platform_role_grants grant_row
        on grant_row.auth_user_id = platform_user.auth_user_id
      where platform_user.auth_user_id = ${actorAuthUserId}::uuid
        and platform_user.status = 'active'
        and grant_row.role_slug = 'ops_admin'
        and grant_row.revoked_at is null
      limit 1
    `;
    if (!authorizedRows[0]) {
      throw new OpsRepositoryError("forbidden", "Operations administrator access is required.");
    }

    const rows = await tx<Array<{
      account_state: OpsCircleMemberAssignment["accountState"];
      complimentary_funded: boolean;
      operator_funded: boolean;
      administrative_onboarding_state: OpsCircleMemberAssignment["administrativeOnboardingState"];
      standing_state: string;
      cancellation_effective_at: Date | string | null;
      assigned_at: Date | string;
      assignment_id: string;
      assignment_kind: "primary" | "affiliation";
      billing_state: OpsCircleMemberAssignment["billingState"];
      circle_id: string;
      email: string;
      member_id: string;
      name: string;
      program_state: OpsCircleMemberAssignment["programState"];
    }>>`
      select
        assignment.id::text as assignment_id,
        coalesce(to_jsonb(assignment)->>'assignment_kind','primary') as assignment_kind,
        assignment.assigned_at,
        assignment.circle_id,
        assignment.member_id,
        member.email,
        coalesce(
          nullif(btrim(person_profile.preferred_name), ''),
          nullif(btrim(person_profile.display_name), ''),
          nullif(btrim(user_profile.display_name), ''),
          nullif(split_part(member.email, '@', 1), ''),
          'Member'
        ) as name,
        private.ruined_member_has_operator_funding(member.id) as operator_funded,
        private.ruined_member_has_complimentary_funding(member.id) as complimentary_funded,
        lifecycle.administrative_onboarding_state,
        lifecycle.standing_state,
        lifecycle.cancellation_effective_at,
        lifecycle.account_state,
        coalesce(private.ruined_member_shared_billing_state(member.id), lifecycle.billing_state) as billing_state,
        lifecycle.program_state
      from circle_member_assignments assignment
      join ruined_members member on member.id = assignment.member_id
      left join member_lifecycle lifecycle on lifecycle.member_id = member.id
      left join person_profiles person_profile on person_profile.person_id = member.person_id
      left join platform_users platform_user on platform_user.person_id = member.person_id
      left join user_profiles user_profile on user_profile.auth_user_id = platform_user.auth_user_id
      where assignment.ended_at is null
      order by assignment.circle_id, assignment.assigned_at, assignment.id
    `;

    // This is occupancy, not the eligible-member picker. Suspended or ended
    // memberships still occupy their existing seats until explicitly removed.
    return rows.map((row) => ({
      accountState: row.account_state,
      assignedAt: new Date(row.assigned_at).toISOString(),
      assignmentKind: row.assignment_kind,
      membershipFunding: row.operator_funded ? "operator" : row.complimentary_funded ? "complimentary" : "self",
      administrativeOnboardingState: row.administrative_onboarding_state,
      standingState: row.standing_state,
      cancellationEffectiveAt: row.cancellation_effective_at ? new Date(row.cancellation_effective_at).toISOString() : null,
      assignmentId: row.assignment_id,
      billingState: row.billing_state,
      circleId: row.circle_id,
      email: row.email,
      memberId: row.member_id,
      name: row.name,
      programState: row.program_state,
    }));
  });
}

export async function getOpsCircleSummaries(
  actorAuthUserId: string,
): Promise<OpsCircleSummary[]> {
  const sql = getBillingDatabase();
  return sql.begin(async (tx) => {
    await requireOpsAdmin(tx, actorAuthUserId);

    const rows = await tx<
      Array<{
        active_members: number | string;
        block_id: string | null;
        block_name: string | null;
        block_status: OpsBlockStatus | null;
        capacity: number;
        story: string | null;
        id: string;
        name: string;
        slug: string;
        status: OpsCircleSummary["status"];
      }>
    >`
      select
        circle.id,
        circle.name,
        circle.slug,
        circle.capacity,
        circle.story,
        circle.status,
        block_assignment.block_id,
        membership_block.name as block_name,
        membership_block.status as block_status,
        private.ruined_circle_participant_count(circle.id) as active_members
      from circles circle
      left join circle_member_assignments assignment on assignment.circle_id = circle.id
      left join block_circle_assignments block_assignment
        on block_assignment.circle_id = circle.id
        and block_assignment.ended_at is null
      left join membership_blocks membership_block
        on membership_block.id = block_assignment.block_id
      group by circle.id, block_assignment.block_id, membership_block.name, membership_block.status
      order by
        case circle.status
          when 'active' then 1
          when 'forming' then 2
          when 'completed' then 3
          else 4
        end,
        circle.created_at asc
    `;

    const shaperRows = await tx<Array<{
      assigned_at: Date | string;
      assignment_id: string;
      auth_user_id: string;
      circle_id: string;
      name: string;
    }>>`
      select
        staff_assignment.id::text as assignment_id,
        staff_assignment.circle_id,
        staff_assignment.auth_user_id,
        staff_assignment.assigned_at,
        coalesce(
          person_profile.preferred_name,
          person_profile.display_name,
          user_profile.display_name,
          platform_user.email_normalized
        ) as name
      from circle_staff_assignments staff_assignment
      join platform_users platform_user
        on platform_user.auth_user_id = staff_assignment.auth_user_id
      left join person_profiles person_profile
        on person_profile.person_id = platform_user.person_id
      left join user_profiles user_profile
        on user_profile.auth_user_id = platform_user.auth_user_id
      where staff_assignment.role_slug = 'circle_leader'
        and staff_assignment.ended_at is null
      order by staff_assignment.assigned_at desc
    `;
    const resourceRows = await tx<Array<{
      assigned_at: Date | string;
      assignment_id: string;
      circle_id: string;
      is_pinned: boolean;
      resource_id: string;
      title: string;
      version: number;
      version_id: string;
    }>>`
      select
        circle_resource.id as assignment_id,
        circle_resource.circle_id,
        circle_resource.learning_resource_id as resource_id,
        circle_resource.learning_resource_version_id as version_id,
        circle_resource.is_pinned,
        circle_resource.created_at as assigned_at,
        resource.title,
        version_record.version
      from circle_resources circle_resource
      join learning_resources resource
        on resource.id = circle_resource.learning_resource_id
      join learning_resource_versions version_record
        on version_record.id = circle_resource.learning_resource_version_id
      where circle_resource.ended_at is null
      order by
        circle_resource.circle_id,
        circle_resource.is_pinned desc,
        circle_resource.position,
        circle_resource.created_at
    `;

    return rows.map((row) => ({
      activeMembers: Number(row.active_members),
      blockId: row.block_id,
      blockName: row.block_name,
      blockStatus: row.block_status,
      capacity: Number(row.capacity),
      story: row.story,
      id: row.id,
      name: row.name,
      resources: resourceRows
        .filter((resource) => resource.circle_id === row.id)
        .map((resource) => ({
          assignedAt: new Date(resource.assigned_at).toISOString(),
          assignmentId: resource.assignment_id,
          isPinned: resource.is_pinned,
          resourceId: resource.resource_id,
          title: resource.title,
          version: Number(resource.version),
          versionId: resource.version_id,
        })),
      shaper: (() => {
        const shaper = shaperRows.find((candidate) => candidate.circle_id === row.id);
        return shaper
          ? {
              assignedAt: new Date(shaper.assigned_at).toISOString(),
              assignmentId: shaper.assignment_id,
              authUserId: shaper.auth_user_id,
              name: shaper.name,
            }
          : null;
      })(),
      slug: row.slug,
      status: row.status,
    }));
  });
}

type CircleShaperMemberRow = {
  original_founder: boolean;
  member_id: string;
  circle_id: string;
  name: string;
  email: string;
  auth_user_id: string | null;
  circle_status: string;
  person_status: string | null;
  user_status: string | null;
  account_state: string | null;
  administrative_onboarding_state: string | null;
  billing_state: string | null;
  membership_state: string;
  program_state: string | null;
  foundations_state: string | null;
  standing_eligible: boolean;
  complimentary_funded: boolean;
  operator_funded: boolean;
  member_access: boolean;
  admin_access: boolean;
  shaper_access: boolean;
  guide_access: boolean;
  revoked_operator_access: boolean;
  pending_operator_invitation: boolean;
  existing_staff_assignment: boolean;
};

async function getCircleShaperMemberRows(
  tx: postgres.TransactionSql,
  circleId: string,
  memberId?: string,
): Promise<CircleShaperMemberRow[]> {
  return tx<CircleShaperMemberRow[]>`
    select member.id as member_id, assignment.circle_id,
      private.ruined_member_has_original_founder_history(member.id) as original_founder,
      coalesce(nullif(btrim(profile.preferred_name), ''), nullif(btrim(profile.display_name), ''),
        nullif(btrim(user_profile.display_name), ''), member.email) as name,
      coalesce(platform_user.email_normalized, member.email) as email,
      platform_user.auth_user_id, circle.status as circle_status,
      person.status as person_status, platform_user.status as user_status,
      lifecycle.account_state, lifecycle.administrative_onboarding_state,
      coalesce(private.ruined_member_shared_billing_state(member.id), lifecycle.billing_state) as billing_state, member.membership_state, lifecycle.program_state, lifecycle.foundations_state,
      coalesce(lifecycle.standing_state = 'active' or (
        lifecycle.standing_state = 'cancellation_requested'
        and lifecycle.cancellation_effective_at > statement_timestamp()
      ), false) as standing_eligible,
      private.ruined_member_has_operator_funding(member.id) as operator_funded,
      private.ruined_member_has_complimentary_funding(member.id) as complimentary_funded,
      exists (select 1 from platform_role_grants grant_row where grant_row.auth_user_id = platform_user.auth_user_id and grant_row.role_slug = 'member' and grant_row.revoked_at is null) as member_access,
      exists (select 1 from platform_role_grants grant_row where grant_row.auth_user_id = platform_user.auth_user_id and grant_row.role_slug = 'ops_admin' and grant_row.revoked_at is null) as admin_access,
      exists (select 1 from platform_role_grants grant_row where grant_row.auth_user_id = platform_user.auth_user_id and grant_row.role_slug = 'circle_leader' and grant_row.revoked_at is null) as shaper_access,
      exists (select 1 from platform_role_grants grant_row where grant_row.auth_user_id = platform_user.auth_user_id and grant_row.role_slug = 'guide' and grant_row.revoked_at is null) as guide_access,
      exists (select 1 from platform_role_grants grant_row where grant_row.auth_user_id = platform_user.auth_user_id and grant_row.role_slug in ('ops_admin', 'circle_leader', 'guide') and grant_row.revoked_at is not null) as revoked_operator_access,
      exists (
        select 1 from passwordless_account_invites invitation
        join operator_invitation_configs config on config.invitation_id = invitation.id
        where (invitation.member_id = member.id or invitation.email_normalized = platform_user.email_normalized)
          and invitation.accepted_at is null and invitation.revoked_at is null
          and (invitation.expires_at is null or invitation.expires_at > statement_timestamp())
      ) as pending_operator_invitation,
      exists (select 1 from circle_staff_assignments staff where staff.auth_user_id = platform_user.auth_user_id and staff.ended_at is null) as existing_staff_assignment
    from circle_member_assignments assignment
    join circles circle on circle.id = assignment.circle_id
    join ruined_members member on member.id = assignment.member_id
    left join people person on person.id = member.person_id
    left join member_lifecycle lifecycle on lifecycle.member_id = member.id
    left join platform_users platform_user on platform_user.member_id = member.id and platform_user.person_id = member.person_id
    left join person_profiles profile on profile.person_id = member.person_id
    left join user_profiles user_profile on user_profile.auth_user_id = platform_user.auth_user_id
    where assignment.circle_id = ${circleId}::uuid and assignment.ended_at is null
      and assignment.assigned_at <= statement_timestamp()
      and (${memberId ?? null}::uuid is null or member.id = ${memberId ?? null}::uuid)
    order by name, member.id
  `;
}

function circleShaperMemberCandidate(row: CircleShaperMemberRow): OpsCircleShaperMemberCandidate {
  let unavailableReason: string | null = null;
  const alreadyAuthorized = row.admin_access || row.shaper_access;
  if (row.circle_status !== "active" && row.circle_status !== "forming") {
    unavailableReason = "Only a forming or active Circle can receive a Circle Supporter.";
  } else if (!row.auth_user_id) {
    unavailableReason = "This member needs to sign in before receiving Circle Supporter access.";
  } else if (row.person_status !== "active" || row.user_status !== "active" || row.account_state !== "active" || !row.member_access) {
    unavailableReason = "Review this member’s account access before assigning a Circle Supporter.";
  } else if (row.pending_operator_invitation) {
    unavailableReason = "Review this member’s pending operator invitation in Operators first.";
  } else if (!alreadyAuthorized && row.guide_access) {
    unavailableReason = "This member is a Guide. Change their operator role in Operators first.";
  } else if (!alreadyAuthorized && (row.revoked_operator_access || row.existing_staff_assignment)) {
    unavailableReason = "Review this member’s previous operator access in Operators before restoring Circle Supporter access.";
  } else if (row.administrative_onboarding_state !== "completed") {
    unavailableReason = "This member needs to finish their membership entry first.";
  } else if (row.foundations_state !== "completed" && !row.original_founder) {
    unavailableReason = "This member needs to complete Foundations before serving as Circle Supporter.";
  } else if (!row.standing_eligible || (row.program_state !== "active" && row.program_state !== "onboarding")) {
    unavailableReason = "Review this member’s standing before assigning them as Circle Supporter.";
  } else if (!row.complimentary_funded && (row.billing_state !== "active" || row.membership_state !== "active")) {
    unavailableReason = "Confirm this member’s active membership before granting Circle Supporter access.";
  }
  return {
    memberId: row.member_id,
    circleId: row.circle_id,
    name: row.name,
    email: row.email,
    authUserId: row.auth_user_id,
    requiresShaperAccess: unavailableReason === null && !alreadyAuthorized,
    unavailableReason,
  };
}

export async function getOpsCircleManagementOptions(
  actorAuthUserId: string,
  circleId?: string,
): Promise<OpsCircleManagementOptions> {
  const sql = getBillingDatabase();
  return sql.begin(async (tx) => {
    await requireOpsAdmin(tx, actorAuthUserId);
    const shaperRows = await tx<Array<{ auth_user_id: string; name: string }>>`
      select
        platform_user.auth_user_id,
        coalesce(
          person_profile.preferred_name,
          person_profile.display_name,
          user_profile.display_name,
          platform_user.email_normalized
        ) as name
      from platform_users platform_user
      join platform_role_grants role_grant
        on role_grant.auth_user_id = platform_user.auth_user_id
       and role_grant.role_slug = 'circle_leader'
       and role_grant.revoked_at is null
      left join person_profiles person_profile
        on person_profile.person_id = platform_user.person_id
      left join user_profiles user_profile
        on user_profile.auth_user_id = platform_user.auth_user_id
      where platform_user.status = 'active'
      order by name, platform_user.auth_user_id
    `;
    const resourceRows = await tx<Array<{
      resource_id: string;
      title: string;
      version: number;
      version_id: string;
    }>>`
      select
        resource.id as resource_id,
        resource.title,
        version_record.id as version_id,
        version_record.version
      from learning_resources resource
      join learning_resource_versions version_record
        on version_record.id = resource.current_version_id
      where resource.status = 'published'
        and version_record.published_at is not null
      order by resource.position, resource.title, version_record.version desc
    `;
    const circleMembers = circleId === undefined ? undefined : !UUID_PATTERN.test(circleId) ? []
      : (await getCircleShaperMemberRows(tx, circleId.toLowerCase())).map(circleShaperMemberCandidate);
    return {
      ...(circleMembers === undefined ? {} : { circleMembers }),
      resources: resourceRows.map((resource) => ({
        resourceId: resource.resource_id,
        title: resource.title,
        version: Number(resource.version),
        versionId: resource.version_id,
      })),
      shapers: shaperRows.map((shaper) => ({
        authUserId: shaper.auth_user_id,
        name: shaper.name,
      })),
    };
  });
}

export async function assignShaperToCircle({
  actorAuthUserId,
  circleId: requestedCircleId,
  shaperAuthUserId: requestedShaperAuthUserId,
  memberId: requestedMemberId,
  grantShaperAccess,
}: {
  actorAuthUserId: string;
  circleId: string;
  shaperAuthUserId?: string;
  memberId?: string;
  grantShaperAccess?: boolean;
}) {
  const memberPath = requestedMemberId !== undefined;
  if (!UUID_PATTERN.test(requestedCircleId)
    || memberPath === (requestedShaperAuthUserId !== undefined)
    || !UUID_PATTERN.test(memberPath ? requestedMemberId! : requestedShaperAuthUserId!)
    || (grantShaperAccess !== undefined && typeof grantShaperAccess !== "boolean")
    || (!memberPath && grantShaperAccess !== undefined)) {
    throw new OpsRepositoryError("invalid_request", "Choose a valid Circle and Circle Supporter.");
  }
  const circleId = requestedCircleId.toLowerCase();
  const memberId = requestedMemberId?.toLowerCase();
  const sql = getBillingDatabase();
  return sql.begin(async (tx) => {
    // Share access-edit ordering before taking account, Circle, or grant locks.
    await tx`select pg_advisory_xact_lock(hashtext('ruined-operator-admins'), 1)`;
    await requireOpsAdmin(tx, actorAuthUserId);
    const responsibility = await tx<Array<{ allowed: boolean }>>`select private.ruined_has_leadership_responsibility(${actorAuthUserId}::uuid, 'supporter_readiness') as allowed`;
    if (!responsibility[0]?.allowed) throw new OpsRepositoryError("forbidden", "Supporter readiness responsibility is required. Configure it in Leadership.");
    let shaper: { auth_user_id: string; name: string };
    let candidate: OpsCircleShaperMemberCandidate | undefined;
    if (memberId !== undefined) {
      // Match transfers: serialize this member, then funding grants, identity,
      // lifecycle and placement, before any Circle row. Never qualify a member
      // by the complimentary funding that this transaction is about to grant.
      await tx`select pg_advisory_xact_lock(hashtext(${memberId}), 2)`;
      await tx`select private.ruined_lock_member_complimentary_funding(${memberId}::uuid)`;
      await tx`
        select auth_user_id from platform_users
        where member_id = ${memberId}::uuid
        order by auth_user_id for update
      `;
      await tx`
        select grant_row.id from platform_role_grants grant_row
        join platform_users platform_user on platform_user.auth_user_id = grant_row.auth_user_id
        where platform_user.member_id = ${memberId}::uuid
        order by grant_row.id for update of grant_row
      `;
      await tx`
        select member.id from ruined_members member
        join people person on person.id = member.person_id
        join member_lifecycle lifecycle on lifecycle.member_id = member.id
        where member.id = ${memberId}::uuid
        for update of member, person, lifecycle
      `;
      await tx`
        select id from circle_member_assignments
        where member_id = ${memberId}::uuid and ended_at is null
        for update
      `;
      const row = (await getCircleShaperMemberRows(tx, circleId, memberId))[0];
      if (!row) {
        throw new OpsRepositoryError("conflict", "This member is no longer in this Circle. Refresh the Circle and choose a current member.");
      }
      candidate = circleShaperMemberCandidate(row);
      if (candidate.unavailableReason || !candidate.authUserId) {
        throw new OpsRepositoryError("conflict", candidate.unavailableReason ?? "This member needs to sign in first.");
      }
      if (candidate.requiresShaperAccess && grantShaperAccess !== true) {
        throw new OpsRepositoryError("conflict", "Confirm granting Circle Supporter access before assigning this member.");
      }
      shaper = { auth_user_id: candidate.authUserId, name: candidate.name };
    } else {
      // Take account/grant locks before the Circle, as member transfers do.
      const shaperRows = await tx<Array<{ auth_user_id: string; name: string }>>`
      select
        platform_user.auth_user_id,
        coalesce(
          person_profile.preferred_name,
          person_profile.display_name,
          user_profile.display_name,
          platform_user.email_normalized
        ) as name
      from platform_users platform_user
      join platform_role_grants role_grant
        on role_grant.auth_user_id = platform_user.auth_user_id
       and role_grant.role_slug = 'circle_leader'
       and role_grant.revoked_at is null
      left join person_profiles person_profile
        on person_profile.person_id = platform_user.person_id
      left join user_profiles user_profile
        on user_profile.auth_user_id = platform_user.auth_user_id
      where platform_user.auth_user_id = ${requestedShaperAuthUserId!.toLowerCase()}::uuid
        and platform_user.status = 'active'
      limit 1
      for update of platform_user, role_grant
    `;
      if (!shaperRows[0]) {
        throw new OpsRepositoryError(
          "conflict",
          "That person needs an active Circle Supporter role before they can lead a Circle.",
        );
      }
      shaper = shaperRows[0];
    }
    const shaperAuthUserId = shaper.auth_user_id;
    const readiness = await tx<Array<{ id: string }>>`
      select ready.id from supporter_readiness_approvals ready
      join platform_users account on account.auth_user_id = ready.auth_user_id
      join circle_member_assignments placement on placement.member_id = account.member_id
      where ready.auth_user_id = ${shaperAuthUserId}::uuid and ready.circle_id = ${circleId}::uuid
        and placement.circle_id = ready.circle_id and placement.ended_at is null and placement.assigned_at <= statement_timestamp()
    `;
    if (!readiness[0]) throw new OpsRepositoryError("conflict", "Approve this Circle member’s readiness in Leadership before assigning service.");
    await tx`select pg_advisory_xact_lock(hashtext(${circleId}), 4)`;
    const circleRows = await tx<Array<{ id: string; name: string; status: OpsCircleSummary["status"] }>>`
      select id, name, status
      from circles
      where id = ${circleId}::uuid
      for update
    `;
    const circle = circleRows[0];
    if (!circle) throw new OpsRepositoryError("not_found", "That Circle could not be found.");
    if (!new Set(["forming", "active"]).has(circle.status)) {
      throw new OpsRepositoryError("conflict", "Only a forming or active Circle can receive a Circle Supporter.");
    }

    const existingRows = await tx<Array<{
      assigned_at: Date | string;
      auth_user_id: string;
      id: string;
    }>>`
      select id::text, auth_user_id, assigned_at
      from circle_staff_assignments
      where circle_id = ${circleId}::uuid
        and role_slug = 'circle_leader'
        and ended_at is null
      limit 1
      for update
    `;
    const existing = existingRows[0];
    if (existing?.auth_user_id === shaperAuthUserId) {
      return {
        assignedAt: new Date(existing.assigned_at).toISOString(),
        assignmentId: existing.id,
        authUserId: existing.auth_user_id,
        circleId,
        created: false,
        name: shaper.name,
        ...(memberId === undefined ? {} : { memberId, shaperAccessGranted: false }),
      };
    }
    if (existing) {
      throw new OpsRepositoryError(
        "conflict",
        "That Circle already has a Circle Supporter. End the current assignment first.",
      );
    }

    const pendingRows = await tx<Array<{ invitation_id: string }>>`
      select config.invitation_id::text from operator_invitation_circles invitation_circle
      join operator_invitation_configs config on config.invitation_id = invitation_circle.invitation_id
      join passwordless_account_invites invitation on invitation.id = config.invitation_id
      where invitation_circle.circle_id = ${circleId}::uuid and config.role_slug = 'circle_leader'
        and invitation.accepted_at is null and invitation.revoked_at is null
        and (invitation.expires_at is null or invitation.expires_at > statement_timestamp())
      limit 1
    `;
    if (pendingRows[0]) {
      throw new OpsRepositoryError("conflict", "That Circle has a pending Circle Supporter invitation. Review it in Operators first.");
    }
    const shaperAccessGranted = candidate?.requiresShaperAccess === true;
    if (shaperAccessGranted) {
      await tx`
        insert into platform_role_grants (auth_user_id, role_slug, granted_by_auth_user_id)
        values (${shaperAuthUserId}::uuid, 'circle_leader', ${actorAuthUserId}::uuid)
      `;
      await writeOpsAudit(tx, {
        action: "operator_access.shaper_granted",
        actorAuthUserId,
        after: { memberId: memberId!, role: "circle_leader", circleIds: [circleId] },
        reason: "Circle Supporter access explicitly confirmed while assigning a Circle member.",
        subjectId: shaperAuthUserId,
        subjectType: "platform_user",
      });
    }

    const insertedRows = await tx<Array<{
      assigned_at: Date | string;
      auth_user_id: string;
      id: string;
    }>>`
      insert into circle_staff_assignments (
        circle_id,
        auth_user_id,
        role_slug,
        assigned_by_auth_user_id
      ) values (
        ${circleId}::uuid,
        ${shaperAuthUserId}::uuid,
        'circle_leader',
        ${actorAuthUserId}::uuid
      )
      returning id::text, auth_user_id, assigned_at
    `;
    const assignment = insertedRows[0];
    if (!assignment) throw new Error("The Circle Supporter assignment could not be created.");
    await writeOpsAudit(tx, {
      action: "circle.shaper_assigned",
      actorAuthUserId,
      after: memberId === undefined ? { circleId, shaperAuthUserId }
        : { circleId, shaperAuthUserId, memberId, shaperAccessGranted },
      subjectId: assignment.id,
      subjectType: "circle_staff_assignment",
    });
    return {
      assignedAt: new Date(assignment.assigned_at).toISOString(),
      assignmentId: assignment.id,
      authUserId: assignment.auth_user_id,
      circleId,
      created: true,
      name: shaper.name,
      ...(memberId === undefined ? {} : { memberId, shaperAccessGranted }),
    };
  });
}

export async function endCircleShaperAssignment({
  actorAuthUserId,
  assignmentId,
}: {
  actorAuthUserId: string;
  assignmentId: string;
}) {
  if (!/^\d+$/.test(assignmentId)) {
    throw new OpsRepositoryError("invalid_request", "Choose a valid Circle Supporter assignment.");
  }
  const sql = getBillingDatabase();
  return sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext('ruined-operator-admins'), 1)`;
    await requireOpsAdmin(tx, actorAuthUserId);
    const responsibility = await tx<Array<{ allowed: boolean }>>`select private.ruined_has_leadership_responsibility(${actorAuthUserId}::uuid, 'supporter_readiness') as allowed`;
    if (!responsibility[0]?.allowed) throw new OpsRepositoryError("forbidden", "Supporter readiness responsibility is required. Configure it in Leadership.");
    const assignmentRows = await tx<Array<{
      auth_user_id: string;
      circle_id: string;
      id: string;
    }>>`
      select id::text, circle_id, auth_user_id
      from circle_staff_assignments
      where id = ${assignmentId}::bigint
        and role_slug = 'circle_leader'
        and ended_at is null
      for update
    `;
    const assignment = assignmentRows[0];
    if (!assignment) {
      throw new OpsRepositoryError("not_found", "That active Circle Supporter assignment could not be found.");
    }
    const endedRows = await tx<Array<{ ended_at: Date | string }>>`
      update circle_staff_assignments
      set
        ended_at = statement_timestamp(),
        ended_by_auth_user_id = ${actorAuthUserId}::uuid,
        end_reason = 'ops_ended_assignment'
      where id = ${assignmentId}::bigint
        and ended_at is null
      returning ended_at
    `;
    const ended = endedRows[0];
    if (!ended) throw new OpsRepositoryError("conflict", "That Circle Supporter assignment is no longer active.");
    await tx`update platform_role_grants set revoked_at = statement_timestamp(), revoke_reason = 'Supporter service ended'
      where auth_user_id = ${assignment.auth_user_id}::uuid and role_slug = 'circle_leader' and revoked_at is null
        and not exists(select 1 from circle_staff_assignments remaining where remaining.auth_user_id = ${assignment.auth_user_id}::uuid and remaining.role_slug = 'circle_leader' and remaining.ended_at is null)`;
    await writeOpsAudit(tx, {
      action: "circle.shaper_assignment_ended",
      actorAuthUserId,
      before: { circleId: assignment.circle_id, shaperAuthUserId: assignment.auth_user_id },
      reason: "ops_ended_assignment",
      subjectId: assignment.id,
      subjectType: "circle_staff_assignment",
    });
    return {
      assignmentId: assignment.id,
      circleId: assignment.circle_id,
      endedAt: new Date(ended.ended_at).toISOString(),
    };
  });
}

export async function assignResourceToCircle({
  actorAuthUserId,
  circleId,
  isPinned,
  resourceId,
}: {
  actorAuthUserId: string;
  circleId: string;
  isPinned: boolean;
  resourceId: string;
}) {
  if (!UUID_PATTERN.test(circleId) || !UUID_PATTERN.test(resourceId)) {
    throw new OpsRepositoryError("invalid_request", "Choose a valid Circle and resource.");
  }
  const sql = getBillingDatabase();
  return sql.begin(async (tx) => {
    await requireOpsAdmin(tx, actorAuthUserId);
    await tx`select pg_advisory_xact_lock(hashtext(${circleId}), 5)`;
    const circleRows = await tx<Array<{ id: string; status: OpsCircleSummary["status"] }>>`
      select id, status
      from circles
      where id = ${circleId}::uuid
      for update
    `;
    const circle = circleRows[0];
    if (!circle) throw new OpsRepositoryError("not_found", "That Circle could not be found.");
    if (!new Set(["forming", "active"]).has(circle.status)) {
      throw new OpsRepositoryError("conflict", "Only a forming or active Circle can receive resources.");
    }

    const resourceRows = await tx<Array<{
      resource_id: string;
      title: string;
      version: number;
      version_id: string;
    }>>`
      select
        resource.id as resource_id,
        resource.title,
        version_record.id as version_id,
        version_record.version
      from learning_resources resource
      join learning_resource_versions version_record
        on version_record.id = resource.current_version_id
      where resource.id = ${resourceId}::uuid
        and resource.status = 'published'
        and version_record.published_at is not null
      limit 1
      for update of resource
    `;
    const resource = resourceRows[0];
    if (!resource) {
      throw new OpsRepositoryError("conflict", "That resource has no published version to assign.");
    }

    const existingRows = await tx<Array<{
      created_at: Date | string;
      id: string;
      is_pinned: boolean;
      learning_resource_version_id: string;
      version: number;
    }>>`
      select
        circle_resource.id,
        circle_resource.learning_resource_version_id,
        circle_resource.is_pinned,
        circle_resource.created_at,
        assigned_version.version
      from circle_resources circle_resource
      join learning_resource_versions assigned_version
        on assigned_version.id = circle_resource.learning_resource_version_id
      where circle_resource.circle_id = ${circleId}::uuid
        and circle_resource.learning_resource_id = ${resourceId}::uuid
        and circle_resource.ended_at is null
      limit 1
      for update of circle_resource
    `;
    const existing = existingRows[0];
    if (existing) {
      return {
        assignedAt: new Date(existing.created_at).toISOString(),
        assignmentId: existing.id,
        circleId,
        created: false,
        isPinned: existing.is_pinned,
        resourceId,
        title: resource.title,
        version: Number(existing.version),
        versionId: existing.learning_resource_version_id,
      };
    }

    const positionRows = await tx<Array<{ next_position: number | string }>>`
      select coalesce(max(position), 0) + 1 as next_position
      from circle_resources
      where circle_id = ${circleId}::uuid
        and ended_at is null
    `;
    const insertedRows = await tx<Array<{ created_at: Date | string; id: string }>>`
      insert into circle_resources (
        circle_id,
        learning_resource_id,
        learning_resource_version_id,
        position,
        is_pinned,
        shared_by_auth_user_id
      ) values (
        ${circleId}::uuid,
        ${resource.resource_id}::uuid,
        ${resource.version_id}::uuid,
        ${Number(positionRows[0]?.next_position ?? 1)},
        ${isPinned},
        ${actorAuthUserId}::uuid
      )
      returning id, created_at
    `;
    const assignment = insertedRows[0];
    if (!assignment) throw new Error("The Circle resource could not be assigned.");
    await writeOpsAudit(tx, {
      action: "circle.resource_assigned",
      actorAuthUserId,
      after: {
        circleId,
        isPinned,
        resourceId: resource.resource_id,
        version: Number(resource.version),
        versionId: resource.version_id,
      },
      subjectId: assignment.id,
      subjectType: "circle_resource",
    });
    return {
      assignedAt: new Date(assignment.created_at).toISOString(),
      assignmentId: assignment.id,
      circleId,
      created: true,
      isPinned,
      resourceId: resource.resource_id,
      title: resource.title,
      version: Number(resource.version),
      versionId: resource.version_id,
    };
  });
}

export async function endCircleResourceAssignment({
  actorAuthUserId,
  assignmentId,
}: {
  actorAuthUserId: string;
  assignmentId: string;
}) {
  if (!UUID_PATTERN.test(assignmentId)) {
    throw new OpsRepositoryError("invalid_request", "Choose a valid Circle resource assignment.");
  }
  const sql = getBillingDatabase();
  return sql.begin(async (tx) => {
    await requireOpsAdmin(tx, actorAuthUserId);
    const assignmentRows = await tx<Array<{
      circle_id: string;
      id: string;
      learning_resource_id: string;
      learning_resource_version_id: string;
    }>>`
      select id, circle_id, learning_resource_id, learning_resource_version_id
      from circle_resources
      where id = ${assignmentId}::uuid
        and ended_at is null
      for update
    `;
    const assignment = assignmentRows[0];
    if (!assignment) {
      throw new OpsRepositoryError("not_found", "That active Circle resource could not be found.");
    }
    const endedRows = await tx<Array<{ ended_at: Date | string }>>`
      update circle_resources
      set
        ended_at = statement_timestamp(),
        ended_by_auth_user_id = ${actorAuthUserId}::uuid,
        end_reason = 'ops_ended_assignment'
      where id = ${assignmentId}::uuid
        and ended_at is null
      returning ended_at
    `;
    const ended = endedRows[0];
    if (!ended) throw new OpsRepositoryError("conflict", "That Circle resource is no longer active.");
    await writeOpsAudit(tx, {
      action: "circle.resource_assignment_ended",
      actorAuthUserId,
      before: {
        circleId: assignment.circle_id,
        resourceId: assignment.learning_resource_id,
        versionId: assignment.learning_resource_version_id,
      },
      reason: "ops_ended_assignment",
      subjectId: assignment.id,
      subjectType: "circle_resource",
    });
    return {
      assignmentId: assignment.id,
      circleId: assignment.circle_id,
      endedAt: new Date(ended.ended_at).toISOString(),
    };
  });
}

export async function createBlock({
  actorAuthUserId,
  name: nameValue,
}: {
  actorAuthUserId: string;
  name: string;
}): Promise<OpsBlockSummary> {
  const name = normalizedCircleName(nameValue);
  const sql = getBillingDatabase();
  return sql.begin(async (tx) => {
    await requireOpsAdmin(tx, actorAuthUserId);
    if (name.length < 2 || name.length > MAX_BLOCK_NAME_LENGTH) {
      throw new OpsRepositoryError(
        "invalid_request",
        `Block names must be between 2 and ${MAX_BLOCK_NAME_LENGTH} characters.`,
      );
    }

    const blockRows = await tx<
      Array<{
        id: string;
        name: string;
        slug: string;
        status: OpsBlockStatus;
      }>
    >`
      insert into membership_blocks (
        id,
        name,
        slug,
        created_by_auth_user_id
      ) values (
        ${randomUUID()}::uuid,
        ${name},
        ${blockSlug(name)},
        ${actorAuthUserId}::uuid
      )
      returning id, name, slug, status
    `;
    const block = blockRows[0];
    if (!block) throw new Error("The Block could not be created.");

    return { ...block, circles: [], currentCircles: 0 };
  });
}

export async function activateBlock({
  actorAuthUserId,
  blockId,
}: {
  actorAuthUserId: string;
  blockId: string;
}): Promise<OpsBlockActivationResult> {
  const sql = getBillingDatabase();
  return sql.begin(async (tx) => {
    await requireOpsAdmin(tx, actorAuthUserId);
    if (!UUID_PATTERN.test(blockId)) {
      throw new OpsRepositoryError("invalid_request", "Choose a valid Block.");
    }

    const blockRows = await tx<
      Array<{
        id: string;
        name: string;
        slug: string;
        status: OpsBlockStatus;
      }>
    >`
      select id, name, slug, status
      from membership_blocks
      where id = ${blockId}::uuid
      limit 1
      for update
    `;
    const block = blockRows[0];
    if (!block) {
      throw new OpsRepositoryError("not_found", "That Block could not be found.");
    }

    const circleRows = await tx<
      Array<{ id: string; name: string; status: OpsCircleSummary["status"] }>
    >`
      select circle.id, circle.name, circle.status
      from block_circle_assignments assignment
      join circles circle on circle.id = assignment.circle_id
      where assignment.block_id = ${blockId}::uuid
        and assignment.ended_at is null
        and circle.status in ('forming', 'active')
      order by circle.created_at asc
    `;
    const currentCircles = circleRows.length;

    if (block.status === "active") {
      return { ...block, activated: false, circles: circleRows, currentCircles };
    }
    if (block.status !== "forming") {
      throw new OpsRepositoryError(
        "conflict",
        "Only a forming Block can be activated.",
      );
    }
    if (currentCircles < 2) {
      throw new OpsRepositoryError(
        "conflict",
        "Assign at least two current Circles before activating the Block.",
      );
    }

    const activatedRows = await tx<Array<{ status: OpsBlockStatus }>>`
      update membership_blocks
      set
        status = 'active',
        starts_at = coalesce(starts_at, statement_timestamp()),
        activated_at = coalesce(activated_at, statement_timestamp()),
        activated_by_auth_user_id = ${actorAuthUserId}::uuid,
        updated_at = statement_timestamp()
      where id = ${blockId}::uuid
        and status = 'forming'
      returning status
    `;
    if (activatedRows[0]?.status !== "active") {
      throw new OpsRepositoryError("conflict", "That Block could not be activated.");
    }

    return {
      ...block,
      activated: true,
      circles: circleRows,
      currentCircles,
      status: "active",
    };
  });
}

export async function getOpsBlockSummaries(
  actorAuthUserId: string,
): Promise<OpsBlockSummary[]> {
  const sql = getBillingDatabase();
  return sql.begin(async (tx) => {
    await requireOpsAdmin(tx, actorAuthUserId);

    const rows = await tx<
      Array<{
        circles: OpsBlockCircleSummary[] | null;
        current_circles: number | string;
        id: string;
        name: string;
        slug: string;
        status: OpsBlockStatus;
      }>
    >`
      select
        membership_block.id,
        membership_block.name,
        membership_block.slug,
        membership_block.status,
        count(circle.id) filter (
          where assignment.ended_at is null
            and circle.status in ('forming', 'active')
        ) as current_circles,
        coalesce(
          jsonb_agg(
            jsonb_build_object(
              'id', circle.id,
              'name', circle.name,
              'status', circle.status
            )
            order by circle.created_at asc
          ) filter (
            where assignment.ended_at is null
              and circle.status in ('forming', 'active')
          ),
          '[]'::jsonb
        ) as circles
      from membership_blocks membership_block
      left join block_circle_assignments assignment
        on assignment.block_id = membership_block.id
        and assignment.ended_at is null
      left join circles circle on circle.id = assignment.circle_id
      group by membership_block.id
      order by
        case membership_block.status
          when 'active' then 1
          when 'forming' then 2
          when 'completed' then 3
          else 4
        end,
        membership_block.created_at asc
    `;

    return rows.map((row) => ({
      circles: Array.isArray(row.circles) ? row.circles : [],
      currentCircles: Number(row.current_circles),
      id: row.id,
      name: row.name,
      slug: row.slug,
      status: row.status,
    }));
  });
}

export async function assignCircleToBlock({
  actorAuthUserId,
  blockId,
  circleId,
}: {
  actorAuthUserId: string;
  blockId: string;
  circleId: string;
}): Promise<OpsBlockCircleAssignmentResult> {
  const sql = getBillingDatabase();
  return sql.begin(async (tx) => {
    await requireOpsAdmin(tx, actorAuthUserId);
    if (!UUID_PATTERN.test(blockId) || !UUID_PATTERN.test(circleId)) {
      throw new OpsRepositoryError("invalid_request", "Choose a valid Block and Circle.");
    }

    await tx`select pg_advisory_xact_lock(hashtext(${circleId}), 3)`;

    const circleRows = await tx<
      Array<{ id: string; status: OpsCircleSummary["status"] }>
    >`
      select id, status
      from circles
      where id = ${circleId}::uuid
      limit 1
      for update
    `;
    const circle = circleRows[0];
    if (!circle) {
      throw new OpsRepositoryError("not_found", "That Circle could not be found.");
    }
    if (circle.status !== "forming" && circle.status !== "active") {
      throw new OpsRepositoryError("conflict", "Only a current Circle can enter a Block.");
    }

    // Circle-first locking matches the last-member archival path, which may
    // reconcile the parent Block after changing the Circle status.
    const blockRows = await tx<Array<{ id: string; status: OpsBlockStatus }>>`
      select id, status
      from membership_blocks
      where id = ${blockId}::uuid
      limit 1
      for update
    `;
    const block = blockRows[0];
    if (!block) {
      throw new OpsRepositoryError("not_found", "That Block could not be found.");
    }
    if (block.status !== "forming" && block.status !== "active") {
      throw new OpsRepositoryError("conflict", "That Block is not accepting Circles.");
    }

    const existingRows = await tx<
      Array<{ assigned_at: Date; block_id: string; circle_id: string; id: string }>
    >`
      select id::text, block_id, circle_id, assigned_at
      from block_circle_assignments
      where circle_id = ${circleId}::uuid
        and ended_at is null
      limit 1
      for update
    `;
    const existing = existingRows[0];
    if (existing?.block_id === blockId) {
      return {
        assignedAt: existing.assigned_at.toISOString(),
        blockId: existing.block_id,
        circleId: existing.circle_id,
        created: false,
        id: existing.id,
      };
    }
    if (existing) {
      throw new OpsRepositoryError("conflict", "That Circle already belongs to a Block.");
    }

    const assignmentRows = await tx<
      Array<{
        assigned_at: Date;
        block_id: string;
        circle_id: string;
        id: string;
      }>
    >`
      insert into block_circle_assignments (
        block_id,
        circle_id,
        assigned_by_auth_user_id
      ) values (
        ${blockId}::uuid,
        ${circleId}::uuid,
        ${actorAuthUserId}::uuid
      )
      returning id::text, block_id, circle_id, assigned_at
    `;
    const assignment = assignmentRows[0];
    if (!assignment) throw new Error("The Block assignment could not be created.");

    await markCalendarAudiencesPendingForBlock(tx, {
      actorAuthUserId,
      blockId: assignment.block_id,
    });

    return {
      assignedAt: assignment.assigned_at.toISOString(),
      blockId: assignment.block_id,
      circleId: assignment.circle_id,
      created: true,
      id: assignment.id,
    };
  });
}

export async function endCircleBlockAssignment({
  actorAuthUserId,
  circleId,
}: {
  actorAuthUserId: string;
  circleId: string;
}): Promise<OpsBlockCircleAssignmentEndResult> {
  const sql = getBillingDatabase();
  return sql.begin(async (tx) => {
    await requireOpsAdmin(tx, actorAuthUserId);
    if (!UUID_PATTERN.test(circleId)) {
      throw new OpsRepositoryError("invalid_request", "Choose a valid assigned Circle.");
    }

    await tx`select pg_advisory_xact_lock(hashtext(${circleId}), 3)`;

    const candidateRows = await tx<Array<{ block_id: string; id: string }>>`
      select id::text, block_id
      from block_circle_assignments
      where circle_id = ${circleId}::uuid
        and ended_at is null
      limit 1
    `;
    const candidate = candidateRows[0];
    if (!candidate) {
      throw new OpsRepositoryError("not_found", "That Circle has no current Block assignment.");
    }

    const circleRows = await tx<Array<{ id: string }>>`
      select id
      from circles
      where id = ${circleId}::uuid
      limit 1
      for update
    `;
    if (!circleRows[0]) {
      throw new OpsRepositoryError("not_found", "That Circle could not be found.");
    }

    const blockRows = await tx<Array<{ id: string }>>`
      select id
      from membership_blocks
      where id = ${candidate.block_id}::uuid
      limit 1
      for update
    `;
    if (!blockRows[0]) {
      throw new OpsRepositoryError("not_found", "That Block could not be found.");
    }

    const assignmentRows = await tx<
      Array<{ block_id: string; circle_id: string; id: string }>
    >`
      select id::text, block_id, circle_id
      from block_circle_assignments
      where id = ${candidate.id}::bigint
        and circle_id = ${circleId}::uuid
        and ended_at is null
      limit 1
      for update
    `;
    const assignment = assignmentRows[0];
    if (!assignment) {
      throw new OpsRepositoryError("conflict", "That Block assignment is no longer current.");
    }

    const endedRows = await tx<Array<{ ended_at: Date }>>`
      update block_circle_assignments
      set
        ended_at = statement_timestamp(),
        ended_by_auth_user_id = ${actorAuthUserId}::uuid,
        end_reason = 'ops_ended_assignment'
      where id = ${assignment.id}::bigint
        and ended_at is null
      returning ended_at
    `;
    const ended = endedRows[0];
    if (!ended) {
      throw new OpsRepositoryError("conflict", "That Block assignment is no longer current.");
    }

    await markCalendarAudiencesPendingForBlock(tx, {
      actorAuthUserId,
      blockId: assignment.block_id,
    });

    const finalBlockRows = await tx<Array<{ status: OpsBlockStatus }>>`
      select status
      from membership_blocks
      where id = ${assignment.block_id}::uuid
      limit 1
    `;
    const finalBlock = finalBlockRows[0];
    if (!finalBlock) {
      throw new OpsRepositoryError("not_found", "That Block could not be found.");
    }

    return {
      blockId: assignment.block_id,
      blockStatus: finalBlock.status,
      circleId: assignment.circle_id,
      endedAt: ended.ended_at.toISOString(),
      id: assignment.id,
    };
  });
}

// Called only after member/assignment/Circle locks, with a fresh deduplicated count.
async function approveCirclePlacement(tx: postgres.TransactionSql, input: { actor: string; memberId: string; circleId: string; capacity: number; projectedCount: number; exceptionReason?: string; reviewId?: string; previousAssignmentId?: string }) {
  const exceptional = input.projectedCount > input.capacity;
  const capability = exceptional || input.reviewId ? "circle_exception" : "circle_placement";
  const [authority] = await tx<Array<{ allowed: boolean }>>`select private.ruined_has_leadership_responsibility(${input.actor}::uuid, ${capability}) as allowed`;
  if (!authority?.allowed) throw new OpsRepositoryError("forbidden", "Active Administrator access is required to approve Circle placement.");
  const reason = input.exceptionReason?.trim() ?? "";
  if (exceptional && (reason.length < 10 || reason.length > 1000)) throw new OpsRepositoryError("invalid_request", "Explain the capacity exception in 10–1000 characters for Administrator review.");
  let reviewId: string | null = null;
  if (input.reviewId) {
    if (!UUID_PATTERN.test(input.reviewId)) throw new OpsRepositoryError("invalid_request", "Choose a valid review.");
    const [review] = await tx<Array<{ id: string; previous_assignment_id: string | null }>>`select id, previous_assignment_id::text from circle_placement_reviews
      where id = ${input.reviewId}::uuid and member_id = ${input.memberId}::uuid and circle_id = ${input.circleId}::uuid and status = 'pending' for update`;
    if (!review || review.previous_assignment_id !== (input.previousAssignmentId ?? null)) throw new OpsRepositoryError("conflict", "This exception request is no longer current. Refresh before reviewing.");
    await tx`update circle_placement_reviews set status = ${exceptional ? "approved" : "placed"}, reviewed_by_auth_user_id = ${input.actor}::uuid,
      reviewed_at = statement_timestamp(), projected_count = ${input.projectedCount} where id = ${review.id}::uuid`;
    reviewId = review.id;
  } else if (exceptional) {
    const [review] = await tx<Array<{ id: string }>>`insert into circle_placement_reviews(member_id, circle_id, previous_assignment_id, requested_by_auth_user_id, reason, status, reviewed_by_auth_user_id, reviewed_at, projected_count)
      values (${input.memberId}::uuid, ${input.circleId}::uuid, ${input.previousAssignmentId ?? null}::bigint, ${input.actor}::uuid,
        ${reason}, 'approved', ${input.actor}::uuid, statement_timestamp(), ${input.projectedCount}) returning id`;
    reviewId = review.id;
  }
  await tx`insert into operator_audit_events(actor_auth_user_id, action, subject_type, subject_id, reason, after_snapshot, metadata, dedupe_key)
    values (${input.actor}::uuid, ${exceptional ? "circle.placement_exception_approved" : "circle.placement_approved"}, 'member', ${input.memberId}, ${reason || "Routine placement approved"},
      ${tx.json({ circleId: input.circleId, projectedCount: input.projectedCount, reviewId, previousAssignmentId: input.previousAssignmentId ?? null })}, '{}'::jsonb, gen_random_uuid()::text)`;
  return reviewId;
}

type CirclePlacementInput = {
  actorAuthUserId: string;
  circleId: string;
  memberId: string;
  exceptionReason?: string;
  reviewId?: string;
};

export type LastSeatChoice = "archive" | "vacant" | "replace";

type CircleTransferInput = {
  lastSeatChoice?: LastSeatChoice;
  replacementMemberId?: string;
  actorAuthUserId: string;
  assignmentId: string;
  fromCircleId: string;
  memberId: string;
  toCircleId: string;
  exceptionReason?: string;
  reviewId?: string;
};

type LockedCirclePlacement = { member_id: string; id: string; circle_id: string };

// Commercial couple changes and roster writes share a nonblocking lock. Acquire
// the requested member first, resolve the current partner, then lock the pair
// before any funding, lifecycle, assignment, Circle, or Calendar row locks.
async function lockCirclePlacementMembers(tx: postgres.TransactionSql, memberId: string) {
  try {
    await tx`select private.ruined_lock_circle_couple_members(array[${memberId}::uuid])`;
    const [pair] = await tx<Array<{ partner_id: string | null }>>`
      select private.ruined_circle_couple_partner(${memberId}::uuid)::text as partner_id`;
    const partnerId = pair?.partner_id ?? null;
    await tx`select private.ruined_lock_circle_couple_members(array[${memberId}::uuid, ${partnerId}::uuid])`;
    const [confirmedPair] = await tx<Array<{ partner_id: string | null }>>`
      select private.ruined_circle_couple_partner(${memberId}::uuid)::text as partner_id`;
    if ((confirmedPair?.partner_id ?? null) !== partnerId) {
      throw new OpsRepositoryError("conflict", "This couples membership changed. Refresh before placing or transferring these members.");
    }
    const memberIds = [...new Set([memberId, ...(partnerId ? [partnerId] : [])])].sort();
    for (const lockedMemberId of memberIds) {
      await tx`select pg_advisory_xact_lock(hashtext(${lockedMemberId}), 2)`;
    }
    for (const lockedMemberId of memberIds) {
      await tx`select private.ruined_lock_member_complimentary_funding(${lockedMemberId}::uuid)`;
    }
    await tx`
      select member.id from ruined_members member
      join member_lifecycle lifecycle on lifecycle.member_id = member.id
      where member.id in (${memberId}::uuid, ${partnerId}::uuid)
      order by member.id for update of member, lifecycle`;
    const placements = await tx<LockedCirclePlacement[]>`
      select member_id::text, id::text, circle_id from circle_member_assignments
      where member_id in (${memberId}::uuid, ${partnerId}::uuid) and ended_at is null
        and coalesce(to_jsonb(circle_member_assignments)->>'assignment_kind','primary')='primary'
      order by member_id, id for update`;
    return { partnerId, placements };
  } catch (error) {
    return rethrowCirclePlacementConflict(error);
  }
}

function rethrowCirclePlacementConflict(error: unknown): never {
  if (error && typeof error === "object" && "code" in error) {
    if (error.code === "40001") {
      throw new OpsRepositoryError("conflict", "This couples membership is being updated. Refresh and try the placement again.");
    }
    if (error.code === "P4206") {
      throw new OpsRepositoryError("conflict", "Couples share a Circle. Refresh both placements and choose the same Circle for these members.");
    }
  }
  throw error;
}

// Hold all Circle/Block rows before a pair's first write, so a second placement
// never acquires an earlier lock class after the first one's Calendar updates.
async function lockCirclePlacementDestinations(tx: postgres.TransactionSql, sourceId: string | null, destinationId: string) {
  await tx`select id from circles where id in (${sourceId}::uuid, ${destinationId}::uuid) order by id for update`;
  await tx`
    select membership_block.id from membership_blocks membership_block
    where exists (select 1 from block_circle_assignments assignment
      where assignment.block_id = membership_block.id
        and assignment.circle_id in (${sourceId}::uuid, ${destinationId}::uuid) and assignment.ended_at is null)
    order by membership_block.id for update`;
}

export async function assignMemberToCircle(input: CirclePlacementInput): Promise<OpsCircleAssignmentResult> {
  return (await assignCircleMembers({ ...input, memberIds: [input.memberId] }))[0];
}

export async function assignCircleMembers(input: Omit<CirclePlacementInput, "memberId"> & { memberIds: string[] }): Promise<OpsCircleAssignmentResult[]> {
  if (!input.memberIds.length || input.memberIds.length > 100 || !input.memberIds.every(id => UUID_PATTERN.test(id))) {
    throw new OpsRepositoryError("invalid_request", "Choose the members to place.");
  }
  return getBillingDatabase().begin(async tx => {
    await tx`select pg_advisory_xact_lock(hashtext('ruined-operator-admins'), 1)`;
    await requireOpsAdmin(tx, input.actorAuthUserId);
    const results: OpsCircleAssignmentResult[] = [];
    for (const memberId of [...new Set(input.memberIds.map(id => id.toLowerCase()))].sort()) {
      results.push(await placeCircleMemberAndPartner(tx, { ...input, memberId }));
    }
    return results;
  }).catch(rethrowCirclePlacementConflict);
}

async function placeCircleMemberAndPartner(tx: postgres.TransactionSql, input: CirclePlacementInput) {
  if (!UUID_PATTERN.test(input.memberId) || !UUID_PATTERN.test(input.circleId)) {
    throw new OpsRepositoryError("invalid_request", "Choose a valid member and Circle.");
  }
  const memberId = input.memberId.toLowerCase();
  const circleId = input.circleId.toLowerCase();
  const { partnerId, placements } = await lockCirclePlacementMembers(tx, memberId);
  const partnerPlacement = placements.find((placement) => placement.member_id === partnerId);
  if (partnerPlacement && partnerPlacement.circle_id !== circleId) {
    throw new OpsRepositoryError("conflict", "Couples share a Circle. Choose the partner’s current Circle, or transfer them together from their existing Circle.");
  }
  await lockCirclePlacementDestinations(tx, null, circleId);
  if (partnerId && !partnerPlacement) {
    await assignMemberToCircleInTransaction(tx, { ...input, memberId: partnerId, circleId, reviewId: undefined });
  }
  return assignMemberToCircleInTransaction(tx, { ...input, memberId, circleId });
}

async function assignMemberToCircleInTransaction(tx: postgres.TransactionSql, {
  actorAuthUserId, circleId, memberId, exceptionReason, reviewId,
}: CirclePlacementInput): Promise<OpsCircleAssignmentResult> {
  const memberRows = await tx<
    Array<{
      account_state: string;
      billing_state: string;
      membership_state: string;
      program_state: string;
      complimentary_funded: boolean;
      operator_funded: boolean;
      administrative_onboarding_state: string;
      standing_state: string;
      cancellation_effective_at: Date | string | null;
    }>
  >`
    select
      lifecycle.account_state,
      coalesce(private.ruined_member_shared_billing_state(member.id), lifecycle.billing_state) as billing_state,
      lifecycle.program_state,
      member.membership_state,
      private.ruined_member_has_operator_funding(member.id) as operator_funded,
      private.ruined_member_has_complimentary_funding(member.id) as complimentary_funded,
      lifecycle.administrative_onboarding_state,
      lifecycle.standing_state,
      lifecycle.cancellation_effective_at
    from ruined_members member
    join member_lifecycle lifecycle on lifecycle.member_id = member.id
    where member.id = ${memberId}::uuid
    limit 1
    for update of member, lifecycle
  `;
  const member = memberRows[0];
  if (!member) {
    throw new OpsRepositoryError("not_found", "That member could not be found.");
  }

  const eligible =
    member.account_state === "active" &&
    member.administrative_onboarding_state === "completed" &&
    (member.complimentary_funded || (member.billing_state === "active" && member.membership_state === "active")) &&
    (member.standing_state === "active" || (member.standing_state === "cancellation_requested" && member.cancellation_effective_at !== null && new Date(member.cancellation_effective_at).getTime() > Date.now())) &&
    (member.program_state === "onboarding" || member.program_state === "active");
  if (!eligible) {
    throw new OpsRepositoryError(
      "conflict",
      "Complete membership entry and confirm active membership before adding this person to a Circle.",
    );
  }

  const existingRows = await tx<
    Array<{ assigned_at: Date; circle_id: string; id: string }>
  >`
    select id::text, circle_id, assigned_at
    from circle_member_assignments
    where member_id = ${memberId}::uuid
      and ended_at is null and coalesce(to_jsonb(circle_member_assignments)->>'assignment_kind','primary')='primary'
    limit 1
    for update
  `;
  const existing = existingRows[0];
  if (existing?.circle_id === circleId) {
    if (reviewId) throw new OpsRepositoryError("conflict", "This member is already placed. Decline the obsolete exception request to close it.");
    return {
      assignedAt: existing.assigned_at.toISOString(),
      circleId: existing.circle_id,
      created: false,
      id: existing.id,
      memberId,
    };
  }
  if (existing) {
    throw new OpsRepositoryError("conflict", "That member already has an active Circle.");
  }

  const circleRows = await tx<
    Array<{ capacity: number; id: string; status: OpsCircleSummary["status"] }>
  >`
    select id, capacity, status
    from circles
    where id = ${circleId}::uuid
    limit 1
    for update
  `;
  const circle = circleRows[0];
  if (!circle) {
    throw new OpsRepositoryError("not_found", "That Circle could not be found.");
  }
  if (!["active","forming","vacant"].includes(circle.status)) {
    throw new OpsRepositoryError("conflict", "That Circle is not accepting members.");
  }

  await endDestinationAffiliation(tx, circleId, memberId, actorAuthUserId);
  const [count] = await tx<Array<{ projected_count: number }>>`
    select private.ruined_circle_participant_count(${circleId}::uuid) + case when exists (
      select 1 from circle_staff_assignments staff join platform_users viewer on viewer.auth_user_id = staff.auth_user_id
      join ruined_members member on member.person_id = viewer.person_id
      where staff.circle_id = ${circleId}::uuid and staff.role_slug = 'circle_leader' and staff.ended_at is null and member.id = ${memberId}::uuid
    ) then 0 else 1 end as projected_count`;
  const approvedReviewId = await approveCirclePlacement(tx, { actor: actorAuthUserId, memberId, circleId, capacity: Number(circle.capacity), projectedCount: Number(count.projected_count), exceptionReason, reviewId });

  const assignmentRows = await tx<
    Array<{ assigned_at: Date; circle_id: string; id: string; member_id: string }>
  >`
    insert into circle_member_assignments (
      circle_id,
      member_id,
      assigned_by_auth_user_id
    ) values (
      ${circleId}::uuid,
      ${memberId}::uuid,
      ${actorAuthUserId}::uuid
    )
    returning id::text, circle_id, member_id, assigned_at
  `;
  const assignment = assignmentRows[0];
  if (circle.status === "vacant") await resumeVacantCircle(tx, circleId);
  if (!assignment) throw new Error("The Circle assignment could not be created.");
  if (approvedReviewId) await tx`update circle_placement_reviews set status = 'placed' where id = ${approvedReviewId}::uuid and status = 'approved'`;

  await markCalendarAudiencesPendingForCircle(tx, {
    actorAuthUserId,
    circleId: assignment.circle_id,
  });

  return {
    assignedAt: assignment.assigned_at.toISOString(),
    circleId: assignment.circle_id,
    created: true,
    id: assignment.id,
    memberId: assignment.member_id,
  };

}

export async function transferMemberToCircle(input: CircleTransferInput): Promise<OpsCircleTransferResult> {
  const { actorAuthUserId } = input;
  const sql = getBillingDatabase();
  return sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext('ruined-operator-admins'), 1)`;
    await requireOpsAdmin(tx, actorAuthUserId);
    if (![input.memberId, input.fromCircleId, input.toCircleId].every((id) => UUID_PATTERN.test(id))
      || !/^[1-9][0-9]{0,18}$/.test(input.assignmentId)
      || BigInt(input.assignmentId) > 9223372036854775807n) {
      throw new OpsRepositoryError("invalid_request", "Choose a valid member, current placement, and destination Circle.");
    }
    const memberId = input.memberId.toLowerCase();
    const fromCircleId = input.fromCircleId.toLowerCase();
    const toCircleId = input.toCircleId.toLowerCase();
    if (fromCircleId === toCircleId) throw new OpsRepositoryError("invalid_request", "Choose a different Circle for this transfer.");
    const { partnerId, placements } = await lockCirclePlacementMembers(tx, memberId);
    const partnerPlacement = placements.find((placement) => placement.member_id === partnerId);
    if (partnerPlacement && ![fromCircleId, toCircleId].includes(partnerPlacement.circle_id)) {
      throw new OpsRepositoryError("conflict", "This couple currently has different Circles. Choose the partner’s Circle or review both placements before transferring them together.");
    }
    await lockCirclePlacementDestinations(tx, fromCircleId, toCircleId);
    if (partnerId && !partnerPlacement) {
      await assignMemberToCircleInTransaction(tx, { actorAuthUserId: input.actorAuthUserId, memberId: partnerId,
        circleId: toCircleId, exceptionReason: input.exceptionReason });
    } else if (partnerPlacement?.circle_id === fromCircleId) {
      await transferMemberToCircleInTransaction(tx, { ...input, memberId: partnerPlacement.member_id,
        assignmentId: partnerPlacement.id, fromCircleId, toCircleId, reviewId: undefined });
    }
    // Requested member goes last: its existing public result reflects any final
    // empty-source and Block retirement after both partners have moved.
    return transferMemberToCircleInTransaction(tx, { ...input, memberId, fromCircleId, toCircleId });
  }).catch(rethrowCirclePlacementConflict);
}

async function transferMemberToCircleInTransaction(tx: postgres.TransactionSql, {
  actorAuthUserId, assignmentId, fromCircleId: sourceId, memberId: normalizedMemberId,
  toCircleId: destinationId, exceptionReason, reviewId, lastSeatChoice, replacementMemberId,
}: CircleTransferInput): Promise<OpsCircleTransferResult> {
  const memberRows = await tx<Array<{
    account_state: string; billing_state: string; membership_state: string; program_state: string;
    complimentary_funded: boolean; operator_funded: boolean; administrative_onboarding_state: string; standing_state: string;
    cancellation_effective_at: Date | string | null;
  }>>`
    select lifecycle.account_state, coalesce(private.ruined_member_shared_billing_state(member.id), lifecycle.billing_state) as billing_state, lifecycle.program_state, member.membership_state,
      private.ruined_member_has_operator_funding(member.id) as operator_funded,
      private.ruined_member_has_complimentary_funding(member.id) as complimentary_funded,
      lifecycle.administrative_onboarding_state, lifecycle.standing_state, lifecycle.cancellation_effective_at
    from ruined_members member
    join member_lifecycle lifecycle on lifecycle.member_id = member.id
    where member.id = ${normalizedMemberId}::uuid
    for update of member, lifecycle
  `;
  const member = memberRows[0];
  if (!member) throw new OpsRepositoryError("not_found", "That member could not be found.");
  if (member.account_state !== "active" || member.administrative_onboarding_state !== "completed"
    || (!member.complimentary_funded && (member.billing_state !== "active" || member.membership_state !== "active"))
    || !(member.standing_state === "active" || (member.standing_state === "cancellation_requested" && member.cancellation_effective_at !== null && new Date(member.cancellation_effective_at).getTime() > Date.now()))
    || !["onboarding", "active"].includes(member.program_state)) {
    throw new OpsRepositoryError("conflict", "Review this member's access before transferring them. Completed entry and active membership are required.");
  }
  const assignmentRows = await tx<Array<{ id: string; circle_id: string }>>`
    select id::text, circle_id from circle_member_assignments
    where member_id = ${normalizedMemberId}::uuid and ended_at is null
      and coalesce(to_jsonb(circle_member_assignments)->>'assignment_kind','primary')='primary'
    for update
  `;
  const previous = assignmentRows[0];
  if (assignmentRows.length !== 1 || previous.id !== assignmentId || previous.circle_id !== sourceId) {
    throw new OpsRepositoryError("conflict", "This member's placement changed. Refresh the Circle before transferring them.");
  }
  const circleRows = await tx<Array<{ id: string; status: OpsCircleSummary["status"]; capacity: number }>>`
    select id, status, capacity from circles
    where id in (${sourceId}::uuid, ${destinationId}::uuid)
    order by id
    for update
  `;
  const source = circleRows.find((circle) => circle.id === sourceId);
  const destination = circleRows.find((circle) => circle.id === destinationId);
  if (!source || !destination) throw new OpsRepositoryError("not_found", "One of these Circles could not be found. Refresh before transferring.");
  if (!["forming","active","vacant"].includes(destination.status)) {
    throw new OpsRepositoryError("conflict", "The destination Circle is not accepting members.");
  }
  const countRows = await tx<Array<{ circle_id: string; active_members: number | string }>>`
    select circle_id, count(*) as active_members from circle_member_assignments
    where circle_id in (${sourceId}::uuid, ${destinationId}::uuid) and ended_at is null
    group by circle_id
  `;
  await endDestinationAffiliation(tx, destinationId, normalizedMemberId, actorAuthUserId);
  const [count] = await tx<Array<{ projected_count: number }>>`
    select private.ruined_circle_participant_count(${destinationId}::uuid) + case when exists (
      select 1 from circle_staff_assignments staff join platform_users viewer on viewer.auth_user_id = staff.auth_user_id
      join ruined_members member on member.person_id = viewer.person_id
      where staff.circle_id = ${destinationId}::uuid and staff.role_slug = 'circle_leader' and staff.ended_at is null and member.id = ${normalizedMemberId}::uuid
    ) then 0 else 1 end as projected_count`;
  const approvedReviewId = await approveCirclePlacement(tx, { actor: actorAuthUserId, memberId: normalizedMemberId, circleId: destinationId, capacity: Number(destination.capacity),
    projectedCount: Number(count.projected_count), previousAssignmentId: assignmentId, exceptionReason, reviewId });
  const sourceCount = Number(countRows.find((row) => row.circle_id === sourceId)?.active_members ?? 0);
  const endedRows = await tx<Array<{ id: string }>>`
    update circle_member_assignments
    set ended_at = statement_timestamp(), end_reason = 'ops_transferred_assignment', ended_by_auth_user_id = ${actorAuthUserId}::uuid
    where id = ${assignmentId}::bigint and member_id = ${normalizedMemberId}::uuid
      and circle_id = ${sourceId}::uuid and ended_at is null
    returning id::text
  `;
  if (!endedRows[0]) throw new OpsRepositoryError("conflict", "This placement is no longer current. Refresh before transferring.");
  // End and start share the exact database timestamp, including sub-millisecond
  // precision. Never rewrite the old assignment's Circle or completion proof.
  const newRows = await tx<Array<{ id: string; assigned_at: Date }>>`
    insert into circle_member_assignments (member_id, circle_id, assigned_by_auth_user_id, assigned_at)
    values (${normalizedMemberId}::uuid, ${destinationId}::uuid, ${actorAuthUserId}::uuid,
      (select ended_at from circle_member_assignments where id = ${assignmentId}::bigint))
    returning id::text, assigned_at
  `;
  const assignment = newRows[0];
  if (!assignment) throw new Error("The transfer could not be saved.");
  if (approvedReviewId) await tx`update circle_placement_reviews set status = 'placed' where id = ${approvedReviewId}::uuid and status = 'approved'`;
  if (destination.status === "vacant") await resumeVacantCircle(tx, destinationId);
  const sourceStatus = await decideLastSeat(tx, {
    actorAuthUserId, circleId: sourceId, departingMemberId: normalizedMemberId,
    status: source.status, remaining: sourceCount - 1, choice: lastSeatChoice, replacementMemberId,
  });
  const blockRows = await tx<Array<{ block_id: string; block_status: OpsBlockStatus }>>`
    select assignment.block_id, membership_block.status as block_status
    from block_circle_assignments assignment
    join membership_blocks membership_block on membership_block.id = assignment.block_id
    where assignment.circle_id = ${sourceId}::uuid and assignment.ended_at is null
    limit 1
  `;
  const result: OpsCircleTransferResult = {
    assignedAt: assignment.assigned_at.toISOString(), circleId: destinationId,
    fromBlockId: blockRows[0]?.block_id ?? null, fromBlockStatus: blockRows[0]?.block_status ?? null,
    fromCircleId: sourceId, fromCircleStatus: sourceStatus,
    id: assignment.id, memberId: normalizedMemberId, previousAssignmentId: assignmentId,
  };
  for (const circle of circleRows) {
    await markCalendarAudiencesPendingForCircle(tx, { actorAuthUserId, circleId: circle.id });
  }
  await writeOpsAudit(tx, {
    action: "circle.member_transferred", actorAuthUserId, subjectType: "member", subjectId: normalizedMemberId,
    before: { assignmentId, circleId: sourceId }, after: result,
  });
  return result;

}

export async function endMemberCircleAssignment({
  actorAuthUserId,
  circleId,
  memberId, assignmentId, lastSeatChoice, replacementMemberId,
}: {
  assignmentId?: string;
  lastSeatChoice?: LastSeatChoice;
  replacementMemberId?: string;
  actorAuthUserId: string;
  circleId?: string;
  memberId: string;
}): Promise<OpsCircleAssignmentEndResult> {
  const sql = getBillingDatabase();
  return sql.begin(async (tx) => {
    // Share the service/transfer lock before member, Circle, or staff rows.
    // Departure closes staff scope in a trigger; optional coverage starts from
    // a staff row, so these writers must serialize before taking either path.
    await tx`select pg_advisory_xact_lock(hashtext('ruined-operator-admins'), 1)`;
    await requireOpsAdmin(tx, actorAuthUserId);
    if (!UUID_PATTERN.test(memberId)) {
      throw new OpsRepositoryError("invalid_request", "Choose a valid assigned member.");
    }
    if (circleId !== undefined && !UUID_PATTERN.test(circleId)) {
      throw new OpsRepositoryError("invalid_request", "Choose a valid Circle.");
    }

    await tx`select pg_advisory_xact_lock(hashtext(${memberId}), 2)`;
    const memberRows = await tx<Array<{ id: string }>>`
      select id
      from ruined_members
      where id = ${memberId}::uuid
      limit 1
      for update
    `;
    if (!memberRows[0]) {
      throw new OpsRepositoryError("not_found", "That member could not be found.");
    }

    if (assignmentId && !/^[1-9][0-9]{0,18}$/.test(assignmentId)) throw new OpsRepositoryError("invalid_request", "Choose a valid Circle seat.");
    const assignmentRows = await tx<
      Array<{ circle_id: string; id: string; member_id: string; assignment_kind: string }>
    >`
      select id::text, circle_id, member_id, coalesce(to_jsonb(circle_member_assignments)->>'assignment_kind','primary') as assignment_kind
      from circle_member_assignments
      where member_id = ${memberId}::uuid
        and ended_at is null
        and (${assignmentId ?? null}::text is null or id::text=${assignmentId ?? null})
        and (${assignmentId ?? null}::text is not null or coalesce(to_jsonb(circle_member_assignments)->>'assignment_kind','primary')='primary')
      limit 1
      for update
    `;
    const assignment = assignmentRows[0];
    if (!assignment) {
      throw new OpsRepositoryError("not_found", "That member has no active Circle assignment.");
    }
    // Check the displayed Circle only after the member lock and current
    // assignment row lock. A stale roster must never end a newer placement.
    if (circleId !== undefined && assignment.circle_id !== circleId.toLowerCase()) {
      throw new OpsRepositoryError(
        "conflict",
        "This member's Circle changed. Refresh the roster before removing them.",
      );
    }

    const circleRows = await tx<Array<{ status: OpsCircleSummary["status"] }>>`
      select status
      from circles
      where id = ${assignment.circle_id}::uuid
      limit 1
      for update
    `;
    const circle = circleRows[0];
    if (!circle) {
      throw new OpsRepositoryError("not_found", "That Circle could not be found.");
    }
    const activeCountRows = await tx<Array<{ active_members: number | string }>>`
      select count(*) as active_members
      from circle_member_assignments
      where circle_id = ${assignment.circle_id}::uuid
        and ended_at is null
    `;
    const activeMembers = Number(activeCountRows[0]?.active_members ?? 0);

    const endedRows = await tx<Array<{ ended_at: Date }>>`
      update circle_member_assignments
      set
        ended_at = statement_timestamp(),
        end_reason = 'ops_ended_assignment',
        ended_by_auth_user_id = ${actorAuthUserId}::uuid
      where id = ${assignment.id}::bigint
        and ended_at is null
      returning ended_at
    `;
    const ended = endedRows[0];
    if (!ended) {
      throw new OpsRepositoryError("conflict", "That Circle assignment is no longer active.");
    }

    await markCalendarAudiencesPendingForCircle(tx, {
      actorAuthUserId,
      circleId: assignment.circle_id,
      ...(assignment.assignment_kind === "affiliation" ? {additionalSeatOnly: true} : {}),
    });

    const finalStatus = await decideLastSeat(tx, {
      actorAuthUserId, circleId: assignment.circle_id, departingMemberId: memberId,
      status: circle.status, remaining: activeMembers - 1, choice: lastSeatChoice, replacementMemberId,
    });
    const blockRows = finalStatus !== circle.status
      ? await tx<Array<{ block_id: string; block_status: OpsBlockStatus }>>`
          select
            assignment.block_id,
            membership_block.status as block_status
          from block_circle_assignments assignment
          join membership_blocks membership_block
            on membership_block.id = assignment.block_id
          where assignment.circle_id = ${assignment.circle_id}::uuid
            and assignment.ended_at is null
          limit 1
        `
      : [];
    const block = blockRows[0] ?? null;

    return {
      blockId: block?.block_id ?? null,
      blockStatus: block?.block_status ?? null,
      circleId: assignment.circle_id,
      circleStatus: finalStatus,
      endedAt: ended.ended_at.toISOString(),
      id: assignment.id,
      memberId: assignment.member_id,
    };
  });
}

async function resumeVacantCircle(tx: postgres.TransactionSql, circleId: string) {
  await tx`update circles set status='active', ends_at=null, updated_at=statement_timestamp()
    where id=${circleId}::uuid and status='vacant'`;
}

async function endDestinationAffiliation(tx: postgres.TransactionSql, circleId: string, memberId: string, actor: string) {
  const [existing] = await tx`select id from circle_member_assignments where member_id=${memberId}::uuid
    and circle_id=${circleId}::uuid and ended_at is null
    and coalesce(to_jsonb(circle_member_assignments)->>'assignment_kind','primary')='affiliation' for update`;
  if (!existing) return;
  await tx`update circle_member_assignments set ended_at=statement_timestamp(),end_reason='primary_placement',ended_by_auth_user_id=${actor}::uuid
    where member_id=${memberId}::uuid and circle_id=${circleId}::uuid and ended_at is null
      and coalesce(to_jsonb(circle_member_assignments)->>'assignment_kind','primary')='affiliation'`;
}

async function decideLastSeat(tx: postgres.TransactionSql, input: {
  actorAuthUserId: string; circleId: string; departingMemberId: string; status: OpsCircleSummary["status"];
  remaining: number; choice?: LastSeatChoice; replacementMemberId?: string;
}): Promise<OpsCircleSummary["status"]> {
  if (input.remaining > 0 || !["active","forming"].includes(input.status)) return input.status;
  const { choice } = input;
  if (!choice || !["archive","vacant","replace"].includes(choice)) {
    throw new OpsRepositoryError("conflict", "This will remove the last member. Choose a replacement founder or admin, keep the Circle vacant, or archive it.");
  }
  if (choice === "replace") {
    if (!input.replacementMemberId || input.departingMemberId.toLowerCase() === input.replacementMemberId.toLowerCase() || !UUID_PATTERN.test(input.replacementMemberId)) {
      throw new OpsRepositoryError("invalid_request", "Choose a different founder or admin to remain in this Circle.");
    }
    await createCircleAffiliation(tx, input.actorAuthUserId, input.circleId, input.replacementMemberId);
    return input.status;
  }
  const status = choice === "archive" ? "archived" : input.status === "forming" ? "forming" : "vacant";
  if (status !== input.status) {
    await tx`update circles set status=${status}, ends_at=statement_timestamp(), updated_at=statement_timestamp()
      where id=${input.circleId}::uuid and status=${input.status}`;
  }
  await writeOpsAudit(tx, { actorAuthUserId: input.actorAuthUserId, action: "circle.last_seat_decided",
    subjectType: "circle", subjectId: input.circleId, after: { status, choice } });
  return status;
}

export async function addCircleAffiliation(input: { actorAuthUserId: string; circleId: string; memberId: string; exceptionReason?: string }) {
  if (![input.memberId,input.circleId].every(id=>UUID_PATTERN.test(id))) throw new OpsRepositoryError("invalid_request","Choose a member and Circle.");
  return getBillingDatabase().begin(async tx => {
    await tx`select pg_advisory_xact_lock(hashtext('ruined-operator-admins'), 1)`;
    await requireOpsAdmin(tx,input.actorAuthUserId);
    return createCircleAffiliation(tx,input.actorAuthUserId,input.circleId,input.memberId,input.exceptionReason);
  });
}

async function createCircleAffiliation(tx: postgres.TransactionSql, actor: string, circleId: string, memberId: string, exceptionReason?: string) {
  const [target] = await tx`select status,capacity from circles where id=${circleId}::uuid for update`;
  if (!target || !["forming","active","vacant"].includes(target.status)) throw new OpsRepositoryError("conflict","Choose an open or vacant Circle.");
  const [member] = await tx`select id from ruined_members where id=${memberId}::uuid and private.ruined_circle_affiliation_eligible(id) for update`;
  if (!member) throw new OpsRepositoryError("conflict","Choose an active founder or member administrator.");
  const [existing] = await tx`select id from circle_member_assignments where circle_id=${circleId}::uuid and member_id=${memberId}::uuid and ended_at is null`;
  if (existing) return { created: false, id: String(existing.id) };
  const [count] = await tx`select private.ruined_circle_participant_count(${circleId}::uuid) + case when exists(
    select 1 from circle_staff_assignments staff join platform_users account on account.auth_user_id=staff.auth_user_id
    where account.member_id=${memberId}::uuid and staff.circle_id=${circleId}::uuid and staff.ended_at is null and staff.role_slug='circle_leader'
    ) then 0 else 1 end as total`;
  await approveCirclePlacement(tx,{actor,circleId,memberId,capacity:target.capacity,projectedCount:count.total,exceptionReason});
  const [seat] = await tx`insert into circle_member_assignments(circle_id,member_id,assigned_by_auth_user_id,assignment_kind)
    values(${circleId}::uuid,${memberId}::uuid,${actor}::uuid,'affiliation') returning id::text`;
  if (target.status==='vacant') await resumeVacantCircle(tx,circleId);
  await markCalendarAudiencesPendingForCircle(tx,{actorAuthUserId:actor,circleId,additionalSeatOnly:true});
  await writeOpsAudit(tx,{actorAuthUserId:actor,action:"circle.affiliation_added",subjectType:"member",subjectId:memberId,after:{circleId,assignmentId:seat.id}});
  return { created: true, id: String(seat.id) };
}
