import "server-only";
import type { TransactionSql } from "postgres";
import { getApplicationDatabase } from "@/lib/database/server";
import { markCalendarAudiencesPendingForMember } from "@/lib/platform/calendar-audience-invalidation";
import { assertCadencePayload, getMemberEmailCadenceDeliveryConfiguration, sendCadencePayload } from "@/lib/communications/member-email-cadence-delivery";
import { assertCadenceRecipientDeliverable } from "@/lib/communications/member-email-cadence-provider";
import { CadenceDeliveryError, readCadenceMeetingUrl } from "@/lib/communications/member-email-cadence-repository";
import { readLifecycleMembers } from "@/lib/communications/member-lifecycle-email-repository";
import type { CadenceEmailPayload } from "@/lib/communications/member-email-cadence-types";
import { renderGraduationEmail } from "./graduation-copy";

type Message = {
  id: string; member_id: string; assignment_id: string | null; kind: "graduation" | "placement" | "transfer";
  first_attempt_at: Date | null; attempts: number; delivery_payload: CadenceEmailPayload | null;
};
const sql = () => getApplicationDatabase();

async function reconcileGraduations() {
  const registrations = await sql()<Array<{member_id:string; experience_id:string; id:string}>>`
    select r.member_id,r.experience_id,r.id from public.experience_registrations r
    join public.experiences e on e.id=r.experience_id
    join private.member_email_cadence_event_bindings b on b.experience_id=e.id and b.kind='foundations_04' and b.track='members'
    cross join private.graduation_workflow_start launch
    left join private.graduation_checks previous on previous.registration_id=r.id
    where r.status='registered' and r.member_id is not null and e.cancelled_at is null and e.status in ('published','completed')
      and e.ends_at<=statement_timestamp() and (
        e.ends_at>=launch.started_at or exists(select 1 from private.foundations_graduation_attestations a
          where a.member_id=r.member_id and a.experience_id=e.id and a.confirmed_at>=launch.started_at)
        or (exists(select 1 from member_lifecycle l where l.member_id=r.member_id and l.foundations_state<>'completed') and (
          exists(select 1 from experience_attendance_events a where a.experience_id=e.id and a.person_id=r.person_id and a.occurred_at>=launch.started_at)
          or exists(select 1 from foundation_enrollments f where f.member_id=r.member_id and f.updated_at>=launch.started_at)
          or exists(select 1 from foundation_unit_progress p join foundation_enrollments f on f.id=p.enrollment_id
            where f.member_id=r.member_id and p.updated_at>=launch.started_at)
          or exists(select 1 from member_practice_work p where p.member_id=r.member_id and p.letter_kept_at>=launch.started_at)
          or exists(select 1 from private.ruined_complete_practice_timeline_entries(r.member_id) entry where entry.updated_at>=launch.started_at)
        )))
      and not exists(select 1 from private.foundations_graduations g where g.member_id=r.member_id)
      and (previous.checked_at is null or previous.checked_at<=statement_timestamp()-interval '5 minutes')
    order by previous.checked_at nulls first,e.ends_at,r.id limit 60`;
  for (const row of registrations) {
    await sql().begin(async tx => {
      const [outcome] = await tx<Array<{state:string}>>`select private.ruined_reconcile_graduation(${row.member_id}::uuid,${row.experience_id}::uuid) as state`;
      if (outcome.state === "graduated") await markCalendarAudiencesPendingForMember(tx,{memberId:row.member_id});
      await tx`insert into private.graduation_checks values(${row.id}::uuid,statement_timestamp())
        on conflict(registration_id) do update set checked_at=excluded.checked_at`;
    });
  }
  const placements = await sql()<Array<{id:string}>>`
    select a.id from circle_member_assignments a join circles c on c.id=a.circle_id
    cross join private.graduation_workflow_start launch
    left join private.foundations_graduations graduate on graduate.member_id=a.member_id
    where a.ended_at is null and a.assigned_at<=statement_timestamp() and a.assignment_kind='primary'
      and c.status='active' and c.activated_at<=statement_timestamp() and (c.ends_at is null or c.ends_at>=statement_timestamp())
      and (graduate.member_id is not null or (greatest(c.activated_at,a.assigned_at)>=launch.started_at and
        (exists(select 1 from member_lifecycle l where l.member_id=a.member_id and l.foundations_state='completed' and l.account_state='active' and l.standing_state='active') or exists(
        select 1 from circle_member_assignments prior where prior.member_id=a.member_id and prior.assignment_kind='primary'
        and prior.circle_id<>a.circle_id and prior.ended_at<=a.assigned_at))))
      and (not exists(select 1 from private.graduation_messages m where m.assignment_id=a.id)
        or (graduate.member_id is not null and not exists(select 1 from operator_tasks t where t.idempotency_key='graduation:gift:'||a.member_id::text)))
    order by a.assigned_at,a.id limit 100`;
  for (const row of placements) await sql()`select private.ruined_reconcile_primary_placement(${row.id}::bigint)`;
  return {registrationsChecked:registrations.length,placementsChecked:placements.length};
}

class Hold extends Error {}
class MissingLeader extends Hold {
  constructor(readonly circleId:string, circleName:string) {super("Assign a Circle leader with a member-facing name to "+circleName);}
}
class Ineligible extends Error {}
async function currentPayload(tx:TransactionSql, message:Message) {
  const [member] = await readLifecycleMembers(tx,message.member_id,true);
  if (!member?.eligible || !member.consentId) throw new Ineligible(member?.reason || "Member email unavailable");
  const [placement] = await tx<Array<{circle_id:string;name:string;id:string}>>`
    select c.id as circle_id,c.name,a.id from circle_member_assignments a join circles c on c.id=a.circle_id
    where a.member_id=${message.member_id}::uuid and a.assignment_kind='primary' and a.ended_at is null
      and a.assigned_at<=statement_timestamp() and c.status='active' and c.activated_at<=statement_timestamp()
      and (c.ends_at is null or c.ends_at>=statement_timestamp()) for share of a,c`;
  const from = process.env.RESEND_FROM_EMAIL?.trim() || "";
  if (message.kind==="graduation") {
    const [proof]=await tx`select e.id from private.foundations_graduations g join experiences e on e.id=g.experience_id
      join private.member_email_cadence_event_bindings b on b.experience_id=e.id and b.kind='foundations_04' and b.track='members'
      join experience_registrations r on r.id=g.registration_id and r.status='registered'
      where g.member_id=${message.member_id}::uuid and e.status in ('published','completed') and e.cancelled_at is null
        and greatest(e.ends_at,((e.ends_at at time zone 'America/Denver')::date+time '19:00') at time zone 'America/Denver')<=statement_timestamp()
      for share of e,b,r`;
    if (!proof) throw new Hold("Waiting for the confirmed Foundations 04 evening");
    return renderGraduationEmail({kind:"graduation",name:member.name,email:member.email,from,circle:placement?.name});
  }
  if (!placement || String(placement.id)!==String(message.assignment_id)) throw new Ineligible("Placement has changed");
  const leaders=await tx<Array<{name:string|null}>>`select coalesce(nullif(trim(p.display_name),''),nullif(trim(p.preferred_name),'')) as name
    from circle_staff_assignments s join platform_users u on u.auth_user_id=s.auth_user_id and u.status='active'
    join people person on person.id=u.person_id and person.status='active'
    join person_profiles p on p.person_id=u.person_id
    where s.circle_id=${placement.circle_id}::uuid and s.role_slug='circle_leader' and s.ended_at is null and s.assigned_at<=statement_timestamp()
      and exists(select 1 from platform_role_grants g where g.auth_user_id=u.auth_user_id and g.role_slug in ('circle_leader','ops_admin') and g.revoked_at is null)
    order by s.assigned_at desc,s.auth_user_id for share of s,u,p,person`;
  if (!leaders.length || leaders.some(row=>!row.name)) throw new MissingLeader(placement.circle_id,placement.name);
  await tx`select private.ruined_graduation_finish_task(${"graduation:circle-leader:"+placement.circle_id})`;
  const calls = [];
  for (const kind of ["circle","membership"] as const) {
    const [call]=await tx<Array<{id:string;starts_at:Date}>>`select e.id,e.starts_at from experiences e
      left join private.member_email_cadence_event_bindings b on b.experience_id=e.id
      where e.status='published' and e.cancelled_at is null and e.starts_at>statement_timestamp()
        and e.registration_mode<>'external'
        and ((${kind}='circle' and e.kind='circle_meeting' and e.visibility='circle' and e.circle_id=${placement.circle_id}::uuid)
          or (${kind}='membership' and e.kind='weekly_call' and e.visibility='all_members' and e.circle_id is null))
        and ((b.kind=${kind} and b.track='members') or (b.experience_id is null and
          (e.kind='weekly_call' or e.kind='circle_meeting')))
        and (e.registration_mode='none' or exists(select 1 from experience_registrations r where r.experience_id=e.id
          and r.member_id=${member.id}::uuid and r.status='registered'))
        and not exists(select 1 from experience_registrations r where r.experience_id=e.id and r.member_id=${member.id}::uuid and r.status='cancelled')
      order by e.starts_at,e.id limit 1 for share of e`;
    if (!call) throw new Hold(`Waiting for the next published ${kind} call for this member`);
    const url=await readCadenceMeetingUrl(tx,call.id,true);
    if (!url) throw new Hold(`The next ${kind} call needs a Google Meet link`);
    calls.push({kind,date:new Date(call.starts_at),url});
  }
  return renderGraduationEmail({kind:message.kind,name:member.name,email:member.email,from,
    circle:placement.name,leaders:leaders.map(row=>row.name!),calls});
}

function deliveryTaskKey(msg:Message) {return "graduation:delivery:"+msg.id;}
async function failure(tx:TransactionSql, msg:Message, error:unknown) {
  const terminal=error instanceof CadenceDeliveryError && error.terminal;
  const uncertain=!!msg.first_attempt_at;
  const expired=uncertain && Date.now()-new Date(msg.first_attempt_at!).getTime()>23*60*60*1000;
  const suppressed=error instanceof CadenceDeliveryError && error.code==="recipient_suppressed";
  const status=(error instanceof Ineligible || suppressed) && !uncertain ? "cancelled" : terminal || expired ||
    (uncertain && (error instanceof Hold || error instanceof Ineligible || msg.attempts>=5)) ? "manual_review" : "pending";
  const reason=error instanceof CadenceDeliveryError ? error.code : error instanceof Hold || error instanceof Ineligible ? error.message : "Delivery temporarily unavailable";
  await tx`update private.graduation_messages set status=${status}, last_error=${reason}, available_at=statement_timestamp()+interval '5 minutes' where id=${msg.id}::uuid`;
  if (error instanceof MissingLeader && status==="pending") {
    await tx`select private.ruined_graduation_task(null::uuid,'foundations.circle_leader',${"graduation:circle-leader:"+error.circleId},
      'Assign the Circle leader',${reason+". Placement emails will resume automatically once the leader and call links are ready. /ops/circles?circleId="+error.circleId},'libby@theruinedproject.com')`;
  } else if (status==="manual_review" || (error instanceof Hold && msg.kind!=="graduation")) {
    await tx`select private.ruined_graduation_task(${msg.member_id}::uuid,'foundations.delivery_review',${deliveryTaskKey(msg)},
      'Review Circle or graduation email',${reason+". Check this member’s primary Circle, leader and published call links. Review provider activity before repeating an uncertain send."},'libby@theruinedproject.com')`;
  } else if(status==="cancelled") await tx`select private.ruined_graduation_finish_task(${deliveryTaskKey(msg)})`;
  return status;
}
async function sendNext(deadline:number) {
  const claim=await sql().begin(async tx=>{
    const [msg]=await tx<Message[]>`select * from private.graduation_messages where status='pending' and due_at<=statement_timestamp()
      and available_at<=statement_timestamp() order by available_at,due_at,id limit 1 for update skip locked`;
    if (!msg) return null;
    try {
      const payload=await currentPayload(tx,msg);
      assertCadencePayload(payload,payload.to);
      if (msg.delivery_payload && !samePayload(msg.delivery_payload,payload)) throw new CadenceDeliveryError("message_changed_after_attempt",true);
      if (msg.first_attempt_at && Date.now()-new Date(msg.first_attempt_at).getTime()>23*60*60*1000) throw new CadenceDeliveryError("provider_replay_window_expired",true);
      // Suppressions and local consent must be checked before freezing a provider attempt.
      await assertCadenceRecipientDeliverable(payload.to,{deadline});
      await tx`update private.graduation_messages set available_at=statement_timestamp()+interval '2 minutes',
        delivery_payload=coalesce(delivery_payload,${tx.json(payload)}), first_attempt_at=coalesce(first_attempt_at,statement_timestamp()),
        attempts=attempts+1 where id=${msg.id}::uuid`;
      return {id:msg.id,attempt:msg.attempts+1};
    } catch(error){return {status:await failure(tx,msg,error)};}
  });
  if (!claim || !claim.id) return claim?.status ?? "empty";
  return sql().begin(async tx=>{
    const [msg]=await tx<Message[]>`select * from private.graduation_messages where id=${claim.id!}::uuid and status='pending' and attempts=${claim.attempt!} for update`;
    if (!msg?.delivery_payload) return "skipped";
    try {
      const current=await currentPayload(tx,msg);
      if (!samePayload(msg.delivery_payload,current)) throw new CadenceDeliveryError("message_changed_after_attempt",true);
      await assertCadenceRecipientDeliverable(current.to,{deadline});
      const provider=await sendCadencePayload(msg.delivery_payload,msg.id,deadline);
      await tx`update private.graduation_messages set status='sent',sent_at=statement_timestamp(),provider_id=${provider},last_error=null where id=${msg.id}::uuid`;
      await tx`select private.ruined_graduation_finish_task(${deliveryTaskKey(msg)})`;
      return "sent";
    } catch(error) {return failure(tx,msg,error);}
  });
}
function samePayload(a:CadenceEmailPayload,b:CadenceEmailPayload) {
  return a.to===b.to && a.from===b.from && a.subject===b.subject && a.text===b.text && a.html===b.html && JSON.stringify(a.replyTo)===JSON.stringify(b.replyTo);
}

export async function processGraduationWorkflow() {
  const reconciled=await reconcileGraduations();
  const config=getMemberEmailCadenceDeliveryConfiguration();
  const outcomes:Record<string,number>={};
  if (config.ready) {
    const deadline=Date.now()+90_000;
    for(let i=0;i<25 && Date.now()+10_000<deadline;i++) {
      const status=await sendNext(deadline);
      if(status==="empty") break;
      outcomes[status]=(outcomes[status] ?? 0)+1;
    }
  }
  return {...reconciled,emailEnabled:config.enabled,emailReady:config.ready,outcomes};
}
