import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import ts from 'typescript';
import {PGlite} from '@electric-sql/pglite';
const source=path=>readFile(new URL(`../${path}`,import.meta.url),'utf8');
const id=n=>`10000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
async function load(path,deps={}){const loaded={exports:{}};const code=ts.transpileModule(await source(path),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;new Function('require','module','exports',code)(name=>{if(name==='server-only')return{};assert.ok(name in deps,name);return deps[name];},loaded,loaded.exports);return loaded.exports;}
function sqlFor(db){const sql=async(strings,...values)=>(await db.query(strings.reduce((s,part,i)=>s+(i?`$${i}`:'')+part,''),values.map(v=>v instanceof Date?v.toISOString():v))).rows;sql.json=value=>JSON.stringify(value);sql.begin=callback=>db.transaction(tx=>callback(sqlFor(tx)));return sql;}
const pricing=await load('src/lib/membership/pricing.ts');
const schedules=await load('src/lib/membership/foundations-schedule.ts');

test('prepaid schedules, paid proofs, activation and full-refund release use the full shipped database guards',async t=>{
  const db=new PGlite(),realNow=Date.now;t.after(async()=>{Date.now=realNow;await db.close();});
  await db.exec('create role anon;create role authenticated;create role service_role;');
  for(const [,path] of (await source('scripts/migrate-platform.mjs')).matchAll(/"\.\.\/(db\/migrations\/[^\"]+)"/g))await db.exec(await source(path));
  const sql=sqlFor(db),tx=callback=>db.transaction(engine=>callback(sqlFor(engine)));
  const commercial=await load('src/lib/membership/commercial-repository.ts',{'@/lib/database/server':{getApplicationDatabase:()=>sql}});
  const calendar=await load('src/lib/platform/ops-calendar-repository.ts',{
    "@/lib/platform/calendar-invitation-pacing": await load("src/lib/platform/calendar-invitation-pacing.ts"),
    'node:crypto':{createHash,randomUUID},'@/lib/database/server':{getApplicationDatabase:()=>sql},
    '@/lib/google/calendar':{getGoogleCalendarConfigurationStatus:()=>({ready:true,organizerEmail:'connect@example.test',calendarId:'primary'}),
      createGoogleCalendarEvent:()=>assert.fail('Refund invalidation cannot call Google'),updateGoogleCalendarEvent:()=>assert.fail('Refund invalidation cannot call Google'),cancelGoogleCalendarEvent:()=>assert.fail('Refund invalidation cannot call Google')},
    '@/lib/google/calendar-model':{},'@/lib/google/communications':{googleCommunicationLivemode:()=>false},
    '@/lib/platform/ops-operating-repository':{},'@/lib/platform/experience-member-access':{},'@/lib/site':{SITE_URL:'https://example.test'},
  });
  const experienceAccess=await load('src/lib/platform/experience-member-access.ts',{'@/lib/membership/access-policy':{}});
  const invalidation=await load('src/lib/platform/calendar-audience-invalidation.ts',{'@/lib/platform/ops-calendar-repository':calendar,'@/lib/platform/experience-member-access':experienceAccess});
  const billingFor=database=>load('src/lib/stripe/billing-repository.ts',{'@/lib/membership/commercial-repository':commercial,'@/lib/membership/pricing':pricing,'@/lib/stripe/database':{getBillingDatabase:()=>database},'@/lib/stripe/membership-state':{normalizeEmail:v=>v.trim().toLowerCase()},'@/lib/platform/calendar-audience-invalidation':invalidation});
  const billing=await billingFor(sql);
  const schedule=schedules.createFoundationsBillingSchedule(new Date(),'monthly');
  const clock=instant=>{Date.now=()=>Date.parse(instant);};
  async function seed(n,{paidAt=new Date(),persist=true,quoteMinutes=60,acceptedSchedule=schedule,chargePrefix="ch",agreementVersion=4}={}){
    const schedule=acceptedSchedule;
    const member=id(n),auth=id(n+1),agreement=id(agreementVersion),acceptance=id(n+3),reservationId=id(n+4),email=`prepaid-${n}@example.test`;
    await db.query('insert into ruined_members(id,email,email_normalized) values($1,$2,$2)',[member,email]);
    const person=(await db.query('select person_id from ruined_members where id=$1',[member])).rows[0].person_id;
    await db.query("insert into member_lifecycle(member_id,account_state) values($1,'active')",[member]);
    await db.query("insert into platform_users(auth_user_id,member_id,person_id,email_normalized,status) values($1,$2,$3,$4,'active')",[auth,member,person,email]);
    await db.query("insert into platform_role_grants(auth_user_id,role_slug) values($1,'member')",[auth]);
    await db.query("update person_email_addresses set verification_state='verified',verified_at=now() where person_id=$1",[person]);
    await db.query("insert into person_profiles(person_id,display_name) values($1,'Synthetic Member') on conflict(person_id) do update set display_name=excluded.display_name",[person]);
    await db.query("insert into person_private_profiles(person_id,birth_date,default_fulfillment_address) values($1,'1990-01-01','{\"countryCode\":\"US\"}') on conflict(person_id) do update set birth_date=excluded.birth_date,default_fulfillment_address=excluded.default_fulfillment_address",[person]);
    await db.query("insert into membership_agreement_versions(id,agreement_key,version,title,body_text,content_sha256,status,published_at) values($1,'ruined_membership',$2,'Test paid terms','Test only',$3,'published',now()) on conflict(id) do nothing",[agreement,agreementVersion,'a'.repeat(64)]);
    const age=(await db.query("insert into member_consents(member_id,consent_type,policy_version,accepted_at,dedupe_key) values($1,'age_attestation','test-age',now(),$2) returning id",[member,`age-${n}`])).rows[0].id;
    await db.query(`insert into membership_agreement_acceptances(id,agreement_version_id,person_id,member_id,accepted_by_auth_user_id,age_attestation_id,signer_name_snapshot,signer_email_snapshot,affirmative_action,accepted_at,agreement_key_snapshot,agreement_version_snapshot,agreement_title_snapshot,agreement_content_sha256,agreement_body_snapshot,dedupe_key)
      values($1,$2,$3,$4,$5,$6,'Synthetic Member',$7,'checkbox_and_submit',now(),'ruined_membership',$8,'Test paid terms',$9,'Test only',$10)`,[acceptance,agreement,person,member,auth,age,email,agreementVersion,'a'.repeat(64),`acceptance-${n}`]);
    const quote=await commercial.reserveCommercialMembership({requestId:reservationId,memberId:member,kind:'individual',plan:'monthly',expiresAt:new Date(Date.now()+quoteMinutes*60000),billingSchedule:schedule});
    await commercial.bindCommercialMembershipPrice({reservationId,stripePriceId:'price_prepaid'});
    const checkout=await billing.reserveMembershipCheckout({acceptanceId:acceptance,attemptId:reservationId,commercialReservationId:reservationId,authUserId:auth,email,plan:'monthly',stripePriceId:'price_prepaid',paidAgreementVersion:`ruined_membership-v${agreementVersion}`});
    assert.deepEqual(checkout.billingSchedule,schedule);assert.equal(checkout.firstChargeAt,null);
    const sub=`sub_prepaid_${n}`,invoice=`in_prepaid_${n}`,customer=`cus_prepaid_${n}`;
    await db.query("insert into stripe_subscriptions(id,member_id,stripe_customer_id,stripe_status,price_id,latest_invoice_id,last_event_created) values($1,$2,$3,'trialing','price_prepaid',$4,1)",[sub,member,customer,invoice]);
    await db.query("update stripe_checkout_attempts set status='completed',stripe_session_id=$2,stripe_subscription_id=$3 where id=$1",[reservationId,`cs_prepaid_${n}`,sub]);
    await db.query('update membership_commercial_reservations set stripe_subscription_id=$2 where id=$1',[reservationId,sub]);
    await db.query("insert into stripe_invoices(id,member_id,stripe_customer_id,stripe_subscription_id,purpose,stripe_status,currency,amount_due,amount_paid,paid_at,last_event_created) values($1,$2,$3,$4,'membership','paid','usd',35900,35900,$5,1)",[invoice,member,customer,sub,paidAt]);
    const contract={id:reservationId,agreementVersion:`ruined_membership-v${agreementVersion}`,memberId:member,subscriptionId:sub,customerId:customer,currency:'usd',billingPlan:'monthly',billingTermsVersion:'membership-billing-v2',startsAt:schedule.serviceStartsAt,initialTermEndsAt:schedule.initialTermEndsAt,installmentDues:34900,billingSchedule:schedule};
    await db.query('insert into stripe_membership_commitments(id,member_id,checkout_attempt_id,agreement_acceptance_id,stripe_subscription_id,stripe_customer_id,livemode,terms_snapshot,terms_sha256) values($1,$2,$1,$3,$4,$5,false,$6,$7)',[reservationId,member,acceptance,sub,customer,JSON.stringify(contract),'b'.repeat(64)]);
    const input={reservationId,contractId:reservationId,memberId:member,subscriptionId:sub,invoiceId:invoice,paymentIntentId:`pi_prepaid_${n}`,chargeId:`${chargePrefix}_prepaid_${n}`,serviceStartsAt:schedule.serviceStartsAt,prepaidThrough:schedule.prepaidThrough,duesAmount:34900,amountPaid:35900,currency:'usd',livemode:false,verifiedAt:new Date(Date.now())};
    if(persist)await tx(sql=>billing.recordMembershipPrepayment(sql,input));
    return {quote,input,member,sub,invoice,reservationId,customer,acceptance,auth,person};
  }
  for(const [month,finalCall] of [['2026-11','2026-11-30T22:00:00.000Z'],['2026-12','2026-12-30T22:00:00.000Z']]){
    const holiday=schedules.foundationsBillingScheduleForMonth(month,'monthly');
    assert.equal(holiday.callStartsAt[3],finalCall);
    assert.equal((await db.query("select private.ruined_valid_prepaid_schedule($1::jsonb,'monthly') valid",[JSON.stringify(holiday)])).rows[0].valid,true);
    const incorrect={...holiday,callStartsAt:[...holiday.callStartsAt.slice(0,3),new Date(Date.parse(holiday.callStartsAt[2])+7*86400000).toISOString()]};
    assert.equal((await db.query("select private.ruined_valid_prepaid_schedule($1::jsonb,'monthly') valid",[JSON.stringify(incorrect)])).rows[0].valid,false);
  }
  for(const plan of ['monthly','annual']) for(const version of ['foundations-prepaid-v1','foundations-prepaid-v2','foundations-prepaid-v3','foundations-prepaid-v4']){
    const december=schedules.foundationsBillingScheduleForMonth('2026-12',plan,version);
    assert.equal((await db.query('select private.ruined_valid_prepaid_schedule($1::jsonb,$2) valid',[JSON.stringify(december),plan])).rows[0].valid,true);
    const mislabeled={...december,version:version==='foundations-prepaid-v2'?'foundations-prepaid-v1':'foundations-prepaid-v2'};
    assert.equal((await db.query('select private.ruined_valid_prepaid_schedule($1::jsonb,$2) valid',[JSON.stringify(mislabeled),plan])).rows[0].valid,false);
  }
  for(const month of ['2027-11','2027-12']) for(const plan of ['monthly','annual']) {
    for(const version of ['foundations-prepaid-v3','foundations-prepaid-v4']) {
      const accepted=schedules.foundationsBillingScheduleForMonth(month,plan,version);
      assert.equal((await db.query('select private.ruined_valid_prepaid_schedule($1::jsonb,$2) valid',[JSON.stringify(accepted),plan])).rows[0].valid,true);
      const mislabeled={...accepted,version:version==='foundations-prepaid-v3'?'foundations-prepaid-v4':'foundations-prepaid-v3'};
      assert.equal((await db.query('select private.ruined_valid_prepaid_schedule($1::jsonb,$2) valid',[JSON.stringify(mislabeled),plan])).rows[0].valid,false);
    }
  }
  for(const month of ['2026-11','2026-12','2027-03','2027-11','2027-12']) {
    const expected=schedules.foundationsBillingScheduleForMonth(month,'monthly');
    for(const completedAt of [new Date(Date.parse(expected.cutoffAt)-1),new Date(expected.cutoffAt)]) {
      const actual=(await db.query('select private.ruined_complimentary_foundations_schedule($1::timestamptz,null) schedule',[completedAt.toISOString()])).rows[0].schedule;
      assert.deepEqual(actual,schedules.createFoundationsBillingSchedule(completedAt,'monthly'),'SQL complimentary and paid scheduling agree at cutoff');
    }
  }
  for(const invalid of [{...schedule,version:undefined},{...schedule,callStartsAt:[schedule.callStartsAt[1],...schedule.callStartsAt.slice(1)]},{...schedule,nextChargeAt:schedule.initialTermEndsAt},{...schedule,extra:true}]){
    assert.equal((await db.query("select private.ruined_valid_prepaid_schedule($1::jsonb,'monthly') valid",[JSON.stringify(invalid)])).rows[0].valid,false);
  }
  const newDecember=schedules.foundationsBillingScheduleForMonth('2026-12','monthly');
  // These historical agreements were accepted before the December 2026 enrollment cutoff.
  const legacyPaymentAt='2026-11-20T18:00:00.000Z';
  clock(legacyPaymentAt);
  for(const [index,version] of ['foundations-prepaid-v1','foundations-prepaid-v2'].entries()){
    const oldDecember=schedules.foundationsBillingScheduleForMonth('2026-12','monthly',version);
    const legacy=await seed(110+index*20,{acceptedSchedule:oldDecember,paidAt:new Date(legacyPaymentAt)});
    await assert.rejects(db.query('update membership_commercial_reservations set billing_schedule=$2::jsonb where id=$1',[legacy.reservationId,JSON.stringify(newDecember)]),/immutable/);
    await assert.rejects(db.query('update stripe_checkout_attempts set billing_schedule=$2::jsonb where id=$1',[legacy.reservationId,JSON.stringify(newDecember)]),/immutable/);
    assert.deepEqual((await db.query('select billing_schedule from membership_commercial_reservations where id=$1',[legacy.reservationId])).rows[0].billing_schedule,oldDecember);
  }
  Date.now=realNow;
  const active=await seed(10),refunded=await seed(30,{chargePrefix:"py"}),late=await seed(50,{persist:false}),missed=await seed(70);
  const linked=await seed(150,{persist:false});
  const rolled=await seed(170,{persist:false,agreementVersion:4});
  const linkPayment={...linked.input,chargeId:'py_3ExampleLinkPayment12345678'};
  for(const chargeId of ['ch_','py_','py__','pi_not_charge','py_bad/slash']) {
    await assert.rejects(tx(sql=>billing.recordMembershipPrepayment(sql,{...linkPayment,chargeId})),/stripe_charge_id_check/);
  }
  const linkProof=await tx(sql=>billing.recordMembershipPrepayment(sql,linkPayment));
  assert.equal(linkProof.chargeId,linkPayment.chargeId);
  await tx(sql=>billing.recordMembershipPrepayment(sql,linkPayment));
  assert.equal((await db.query('select count(*) from stripe_membership_prepaid_proofs where reservation_id=$1',[linked.reservationId])).rows[0].count,1,'Link payment replay does not duplicate proof');
  for(const change of [{chargeId:'py_foreign'},{amountPaid:34900},{livemode:true},{memberId:active.member}]) {
    await assert.rejects(tx(sql=>billing.recordMembershipPrepayment(sql,{...linkPayment,...change})),error=>error.code==='prepaid_payment_identity_mismatch'||error.message==='Prepaid proof must match the accepted schedule, contract and verified invoice.');
  }
  await assert.rejects(db.query('update stripe_membership_prepaid_proofs set stripe_charge_id=$2 where reservation_id=$1',[linked.reservationId,'ch_rebound']),/immutable/);
  const consent={memberId:active.member,attemptId:active.reservationId,acceptanceId:active.acceptance,plan:'monthly',priceId:'price_prepaid',subscriptionId:active.sub,billingTermsVersion:'membership-billing-v2',offerId:active.quote.offerId,commercialReservationId:active.reservationId,billingSchedule:schedule};
  assert.equal(await billing.hasMembershipCheckoutConsent(sql,consent),true);
  assert.equal(await billing.hasMembershipCheckoutConsent(sql,{...consent,billingSchedule:null}),false);
  await assert.rejects(db.query("update membership_commercial_reservations set billing_schedule=jsonb_set(billing_schedule,'{cohortMonth}','\"2099-12\"') where id=$1",[active.reservationId]),/immutable/);
  await assert.rejects(db.query('update stripe_checkout_attempts set billing_schedule=null where id=$1',[active.reservationId]),/immutable/);
  await assert.rejects(tx(sql=>billing.recordMembershipPrepayment(sql,{...active.input,chargeId:'ch_foreign'})),error=>error.code==='prepaid_payment_identity_mismatch');
  await assert.rejects(commercial.activateCommercialMembership({reservationId:active.reservationId,stripeSubscriptionId:active.sub}),/required/);
  assert.equal((await commercial.getCommercialMembershipReservation(active.reservationId)).status,'reserved');
  assert.equal((await db.query('select billing_state from member_lifecycle where member_id=$1',[active.member])).rows[0].billing_state,'pending');
  const rls=(await db.query("select relrowsecurity from pg_class where relname='stripe_membership_prepaid_proofs'")).rows[0];assert.equal(rls.relrowsecurity,true);
  assert.equal((await db.query("select has_table_privilege('authenticated','stripe_membership_prepaid_proofs','select') allowed")).rows[0].allowed,false);
  await assert.rejects(db.query('delete from stripe_membership_prepaid_proofs where reservation_id=$1',[active.reservationId]),/cannot be deleted/);
  const cancelId=id(1000),canceledAt=new Date(realNow()-1000);
  const calendarId=id(9900),organizer=id(11);
  await db.query("insert into platform_role_grants(auth_user_id,role_slug) values($1,'ops_admin')",[organizer]);
  await db.query(`insert into experiences(id,slug,kind,title,starts_at,ends_at,visibility,registration_mode,status,published_at,created_by_auth_user_id)
    values($1,'refund-calendar','weekly_call','Prepaid Foundations',now()+interval '10 days',now()+interval '10 days 90 minutes','invite_only','internal','published',now(),$2)`,[calendarId,organizer]);
  await db.query(`insert into experience_registrations(experience_id,person_id,member_id,status,source)
    select $1,person_id,id,'registered','ops' from ruined_members where id=$2`,[calendarId,refunded.member]);
  await db.query(`insert into experience_calendar_links(experience_id,organizer_email,organizer_calendar_id,provider_event_id,livemode,status,
    desired_experience_version,synced_experience_version,desired_attendee_revision,synced_attendee_revision,last_synced_at,created_by_auth_user_id,updated_by_auth_user_id)
    values($1,'connect@example.test','primary','prepaid-refund-calendar',false,'active',1,1,1,1,now(),$2,$2)`,[calendarId,organizer]);
  const calendarLink=async()=>(await db.query('select status,desired_attendee_revision,synced_attendee_revision,updated_by_auth_user_id,version from experience_calendar_links where experience_id=$1',[calendarId])).rows[0];
  const assertCalendarPending=async revision=>{const link=await calendarLink();assert.equal(link.status,'pending_update');assert.equal(Number(link.desired_attendee_revision),revision);assert.equal(link.updated_by_auth_user_id,organizer);};
  const calendarSynced=()=>db.query("update experience_calendar_links set status='active',synced_attendee_revision=desired_attendee_revision,last_synced_at=now(),version=version+1 where experience_id=$1",[calendarId]);
  await db.query("insert into stripe_membership_cancellations(id,contract_id,requested_by_member_id,intent,quote_snapshot,quote_sha256,ledger_revision,buyout_dues,effective_at,status,provider_idempotency_key,billing_stopped_at,billing_stop_evidence) values($1,$2,$3,'cancel_before_start','{}',$4,0,0,$5,'billing_stopped','prepaid-refund-test',$5,'{}')",[cancelId,refunded.reservationId,refunded.member,'c'.repeat(64),canceledAt]);
  await db.query("update stripe_subscriptions set stripe_status='canceled' where id=$1",[refunded.sub]);
  const refund={reservationId:refunded.reservationId,subscriptionId:refunded.sub,cancellationId:cancelId,invoiceId:refunded.invoice,paymentIntentId:refunded.input.paymentIntentId,chargeId:refunded.input.chargeId,refundId:'pyr_prepaid_test',status:'pending',amount:35900,currency:'usd',livemode:false,canceledAt,verifiedAt:new Date(realNow())};
  for(const refundId of ['re_','pyr_','pyr__','py_not_refund','pyr_bad/slash']) {
    await assert.rejects(tx(sql=>billing.recordPrepaidMembershipRefund(sql,{...refund,refundId})),error=>error.code==='prepaid_refund_identity_mismatch');
  }
  await tx(sql=>billing.recordPrepaidMembershipRefund(sql,refund));
  await assertCalendarPending(2);await calendarSynced();
  const pendingSynced=await calendarLink();
  await tx(sql=>billing.recordPrepaidMembershipRefund(sql,{...refund,verifiedAt:new Date(realNow()+1)}));
  assert.deepEqual(await calendarLink(),pendingSynced,'Refreshing the same verified refund cannot queue another Calendar sync');
  await tx(sql=>billing.recordPrepaidMembershipRefund(sql,{...refund,status:'succeeded',verifiedAt:new Date(realNow()-60000)}));
  assert.deepEqual(await calendarLink(),pendingSynced,'Older refund evidence cannot dirty Calendar');
  const release={reservationId:refunded.reservationId,stripeSubscriptionId:refunded.sub,canceledAt};
  await assert.rejects(commercial.releasePrepaidCommercialMembership(release),/refund/);
  await tx(sql=>billing.recordPrepaidMembershipRefund(sql,{...refund,status:'succeeded',amount:34900,verifiedAt:new Date(realNow()+2)}));
  await assertCalendarPending(3);await calendarSynced();
  await assert.rejects(commercial.releasePrepaidCommercialMembership(release),/refund/,'tax must also be refunded');
  await tx(sql=>billing.recordPrepaidMembershipRefund(sql,{...refund,status:'succeeded',verifiedAt:new Date(realNow()+3)}));
  await assertCalendarPending(4);await calendarSynced();
  const refundedSynced=await calendarLink();
  await tx(sql=>billing.recordPrepaidMembershipRefund(sql,{...refund,status:'succeeded',verifiedAt:new Date(realNow()+4)}));
  assert.deepEqual(await calendarLink(),refundedSynced,'Completed-refund replay does not dirty Calendar');
  assert.equal((await db.query('select billing_state from member_lifecycle where member_id=$1',[refunded.member])).rows[0].billing_state,'pending','Pre-service refunds invalidate invitations without changing member lifecycle');
  await commercial.releasePrepaidCommercialMembership(release);await commercial.releasePrepaidCommercialMembership(release);
  assert.equal((await commercial.getCommercialMembershipReservation(refunded.reservationId)).status,'released');
  await tx(sql=>billing.recordMembershipPrepayment(sql,{...refunded.input,verifiedAt:new Date(realNow())}));
  assert.equal((await billing.getMembershipPrepayment(sql,{reservationId:refunded.reservationId})).refundState,'refunded','late paid invoice must never clear refund');
  await assert.rejects(commercial.activateCommercialMembership({reservationId:refunded.reservationId,stripeSubscriptionId:refunded.sub}),/unavailable/);
  clock(new Date(Date.parse(schedule.cutoffAt)-60000).toISOString());
  const nearCutoff=await seed(90,{persist:false,quoteMinutes:0.5,paidAt:new Date(Date.now())});
  const nearExpiry=(await db.query('select expires_at from stripe_checkout_attempts where id=$1',[nearCutoff.reservationId])).rows[0].expires_at;
  assert.ok(new Date(nearExpiry).getTime()>Date.parse(schedule.cutoffAt),'Stripe30-minute Session minimum may extend past cutoff; verified invoice time still enforces cohort assignment');
  clock(schedule.cutoffAt);
  await db.query('update stripe_invoices set paid_at=$2 where id=$1',[late.invoice,schedule.cutoffAt]);
  await tx(sql=>billing.recordMembershipPrepayment(sql,{...late.input,verifiedAt:new Date(Date.now())}));
  const lateProof=await billing.getMembershipPrepayment(sql,{subscriptionId:late.sub});assert.equal(lateProof.refundState,'review_required');assert.equal(lateProof.reviewReason,'cohort_cutoff_missed');
  assert.ok((await billing.listMembershipPrepaymentsDue({now:new Date(Date.now())})).some(p=>p.reservationId===late.reservationId),'late prepayments require immediate cohort reconciliation before service');
  await db.query('update stripe_invoices set paid_at=$2 where id=$1',[rolled.invoice,schedule.cutoffAt]);
  await tx(sql=>billing.recordMembershipPrepayment(sql,{...rolled.input,verifiedAt:new Date(Date.now())}));
  const effective=schedules.resolveFoundationsEnrollmentSchedule(schedule,new Date(schedule.cutoffAt),'monthly');
  const originalTerms=(await db.query('select terms_snapshot from stripe_membership_commitments where id=$1',[rolled.reservationId])).rows[0].terms_snapshot;
  const insertRollover=target=>db.query(`insert into private.membership_cohort_rollovers(reservation_id,contract_id,stripe_subscription_id,stripe_invoice_id,paid_at,accepted_schedule,effective_schedule)
    values($1,$1,$2,$3,$4,$5,$6)`,[rolled.reservationId,rolled.sub,rolled.invoice,schedule.cutoffAt,JSON.stringify(schedule),JSON.stringify(target)]);
  await assert.rejects(insertRollover(schedules.foundationsBillingScheduleForMonth('2027-05','monthly')),/actual payment time/);
  await insertRollover(effective);
  assert.deepEqual((await db.query('select private.ruined_effective_prepaid_schedule($1) as schedule',[rolled.reservationId])).rows[0].schedule,schedule,'Pending provider work cannot move service dates or grant access');
  await assert.rejects(db.query("update stripe_membership_prepaid_proofs set refund_state='none',review_reason=null where reservation_id=$1",[rolled.reservationId]),/cannot regress/);
  const evidence={subscriptionId:rolled.sub,invoiceId:rolled.invoice,status:'trialing',trialEnd:effective.prepaidThrough,billingCycleAnchor:effective.nextChargeAt,
    adjustmentInvoiceId:'in_rollover_zero',latestInvoiceId:'in_rollover_zero',noAdditionalCharges:true,noPendingInvoiceItems:true,amountPaid:35900,paymentIntentId:rolled.input.paymentIntentId,chargeId:rolled.input.chargeId};
  await assert.rejects(db.query("update private.membership_cohort_rollovers set status='completed',completed_at=now(),provider_evidence=$2 where reservation_id=$1",[rolled.reservationId,JSON.stringify({...evidence,billingCycleAnchor:schedule.nextChargeAt})]),/verified provider billing/);
  await tx(async sql=>{await sql`update private.membership_cohort_rollovers set status='completed',completed_at=clock_timestamp(),provider_evidence=${sql.json(evidence)}::jsonb where reservation_id=${rolled.reservationId}::uuid`;
    await sql`update stripe_membership_prepaid_proofs set refund_state='none',review_reason=null where reservation_id=${rolled.reservationId}::uuid`;});
  assert.deepEqual((await db.query('select private.ruined_effective_prepaid_schedule($1) as schedule',[rolled.reservationId])).rows[0].schedule,effective);
  const effectiveTerms=(await db.query('select private.ruined_effective_membership_terms($1) as terms',[rolled.reservationId])).rows[0].terms;
  assert.equal(effectiveTerms.startsAt,effective.serviceStartsAt);assert.equal(effectiveTerms.initialTermEndsAt,effective.initialTermEndsAt);
  assert.deepEqual((await db.query('select terms_snapshot from stripe_membership_commitments where id=$1',[rolled.reservationId])).rows[0].terms_snapshot,originalTerms,'Signed contract preserved');
  assert.deepEqual((await db.query('select billing_schedule from membership_commercial_reservations where id=$1',[rolled.reservationId])).rows[0].billing_schedule,schedule);
  await assert.rejects(db.query("update private.membership_cohort_rollovers set effective_schedule=$2 where reservation_id=$1",[rolled.reservationId,JSON.stringify(schedule)]),/immutable/);
  await tx(sql=>billing.recordMembershipPrepayment(sql,{...rolled.input,verifiedAt:new Date(Date.now())}));
  const rolledProof=await billing.getMembershipPrepayment(sql,{reservationId:rolled.reservationId});
  assert.equal(rolledProof.refundState,'none');assert.equal(rolledProof.serviceStartsAt.toISOString(),effective.serviceStartsAt);
  clock(new Date(Date.parse(schedule.serviceStartsAt)+1000).toISOString());
  await assert.rejects(commercial.activateCommercialMembership({reservationId:rolled.reservationId,stripeSubscriptionId:rolled.sub}),/required/,'Old service start must not activate rolled membership');
  await db.query("insert into stripe_invoices(id,member_id,stripe_customer_id,stripe_subscription_id,purpose,stripe_status,currency,amount_due,amount_paid,paid_at,last_event_created) values('in_rollover_zero',$1,$2,$3,'membership','paid','usd',0,0,$4,2)",[rolled.member,rolled.customer,rolled.sub,new Date(Date.now())]);
  await db.query("update stripe_subscriptions set latest_invoice_id='in_rollover_zero' where id=$1",[rolled.sub]);
  clock(new Date(Date.parse(effective.serviceStartsAt)+1000).toISOString());
  await tx(sql=>billing.recordMembershipPrepayment(sql,{...rolled.input,verifiedAt:new Date(Date.now())}));
  await commercial.activateCommercialMembership({reservationId:rolled.reservationId,stripeSubscriptionId:rolled.sub});
  assert.equal((await commercial.getCommercialMembershipReservation(rolled.reservationId)).status,'activated','Exact recorded $0 rollover invoice retains original paid coverage at the effective service start');
  clock(new Date(Date.parse(effective.prepaidThrough)+1000).toISOString());
  await tx(sql=>billing.recordMembershipPrepayment(sql,{...rolled.input,verifiedAt:new Date(Date.now())}));
  await db.query("update stripe_subscriptions set stripe_status='active' where id=$1",[rolled.sub]);
  await assert.rejects(commercial.activateCommercialMembership({reservationId:rolled.reservationId,stripeSubscriptionId:rolled.sub}),/required/,'The zero-dollar rollover adjustment cannot stand in for a paid renewal after coverage ends');

  clock(new Date(Date.parse(schedule.serviceStartsAt)+1000).toISOString());
  await assert.rejects(commercial.activateCommercialMembership({reservationId:active.reservationId,stripeSubscriptionId:active.sub}),/required/,'stale proof cannot activate');
  await tx(sql=>billing.recordMembershipPrepayment(sql,{...active.input,verifiedAt:new Date(Date.now())}));
  await commercial.activateCommercialMembership({reservationId:active.reservationId,stripeSubscriptionId:active.sub});
  assert.equal((await commercial.getCommercialMembershipReservation(active.reservationId)).status,'activated');
  assert.ok((await billing.getMembershipPrepayment(sql,{subscriptionId:active.sub})).activatedAt);
  await assert.rejects(commercial.activateCommercialMembership({reservationId:late.reservationId,stripeSubscriptionId:late.sub}),/required/);
  const lateCancellation=id(1001),lateCanceledAt=new Date(Date.now());
  await db.query("insert into stripe_membership_cancellations(id,contract_id,requested_by_member_id,intent,quote_snapshot,quote_sha256,ledger_revision,buyout_dues,effective_at,status,provider_idempotency_key,billing_stopped_at,billing_stop_evidence) values($1,$2,$3,'cancel_before_start','{}',$4,0,0,$5,'billing_stopped','late-refund-test',$5,'{}')",[lateCancellation,late.reservationId,late.member,'d'.repeat(64),lateCanceledAt]);
  await db.query("update stripe_subscriptions set stripe_status='canceled' where id=$1",[late.sub]);
  const lateRefund={...refund,reservationId:late.reservationId,subscriptionId:late.sub,cancellationId:lateCancellation,invoiceId:late.invoice,paymentIntentId:late.input.paymentIntentId,chargeId:late.input.chargeId,refundId:'re_cutoff_missed',status:'succeeded',canceledAt:lateCanceledAt,verifiedAt:new Date(Date.now())};
  await assert.rejects(tx(sql=>billing.recordPrepaidMembershipRefund(sql,lateRefund)),/After-start cancellation requires/);
  // Replace this unconfirmed test-only execution with the separately authorized
  // invalid-enrollment snapshot. The production executor creates it once.
  await db.query("update stripe_membership_cancellations set status='abandoned' where id=$1",[lateCancellation]);
  const invalidCancellation=id(1002);
  await db.query("insert into stripe_membership_cancellations(id,contract_id,requested_by_member_id,intent,quote_snapshot,quote_sha256,ledger_revision,buyout_dues,effective_at,status,provider_idempotency_key,billing_stopped_at,billing_stop_evidence) values($1,$2,$3,'cancel_before_start',$4,$5,0,0,$6,'billing_stopped','invalid-cohort-refund-test',$6,'{}')",[invalidCancellation,late.reservationId,late.member,JSON.stringify({invalidEnrollmentReason:'cohort_cutoff_missed'}),'e'.repeat(64),lateCanceledAt]);
  await tx(sql=>billing.recordPrepaidMembershipRefund(sql,{...lateRefund,cancellationId:invalidCancellation}));
  assert.ok((await billing.listMembershipPrepaymentsDue({now:new Date(Date.now()),livemode:false})).some(p=>p.reservationId===late.reservationId),'fully refunded pending release remains discoverable');
  await commercial.releasePrepaidCommercialMembership({reservationId:late.reservationId,stripeSubscriptionId:late.sub,canceledAt:lateCanceledAt});
  assert.equal((await commercial.getCommercialMembershipReservation(late.reservationId)).status,'released');
  clock(new Date(Date.parse(schedule.prepaidThrough)+1000).toISOString());
  await tx(sql=>billing.recordMembershipPrepayment(sql,{...missed.input,verifiedAt:new Date(Date.now())}));
  await assert.rejects(commercial.activateCommercialMembership({reservationId:missed.reservationId,stripeSubscriptionId:missed.sub}),/required/,'expired prepaid period needs current recurring payment');
  await db.query("insert into stripe_invoices(id,member_id,stripe_customer_id,stripe_subscription_id,purpose,stripe_status,currency,amount_due,amount_paid,paid_at,last_event_created) values('in_later',$1,$2,$3,'membership','paid','usd',35900,35900,$4,2)",[missed.member,missed.customer,missed.sub,new Date(Date.now())]);
  await db.query("update stripe_subscriptions set stripe_status='active',latest_invoice_id='in_later' where id=$1",[missed.sub]);
  await commercial.activateCommercialMembership({reservationId:missed.reservationId,stripeSubscriptionId:missed.sub});
  assert.equal((await commercial.getCommercialMembershipReservation(missed.reservationId)).status,'activated');
  assert.equal((await billing.getMembershipPrepayment(sql,{subscriptionId:missed.sub})).serviceStartsAt.toISOString(),schedule.serviceStartsAt,'late activation never resets initial term');
  Date.now=realNow;

  await t.test('provider reconciliation completes paid prepaid intake without inventing an invoice webhook',async t=>{
    const policy=await load('src/lib/membership/access-policy.ts');
    const who=await seed(10000);
    await db.query("insert into member_registration_access(member_id,payment_setup_account_id,payment_setup_livemode) values($1,'acct_prepaid_fixture',false)",[who.member]);
    await db.query("update stripe_checkout_attempts set payment_setup_account_id='acct_prepaid_fixture',payment_setup_livemode=false where id=$1",[who.reservationId]);
    await db.query("insert into stripe_checkout_sessions(id,member_id,stripe_customer_id,stripe_subscription_id,payment_status,session_status,livemode,last_event_created) values($1,$2,$3,$4,'paid','complete',false,1)",[`cs_prepaid_10000`,who.member,who.customer,who.sub]);
    await db.query("insert into member_onboardings(member_id,state,form_version,profile_completed_at,agreement_completed_at,started_at) values($1,'in_progress','administrative-v1',now(),now(),now()) on conflict(member_id) do update set state='in_progress',profile_completed_at=now(),agreement_completed_at=now()",[who.member]);
    await db.query("update member_lifecycle set administrative_onboarding_state='in_progress' where member_id=$1",[who.member]);
    const current=async engine=>(await engine.query(`select lifecycle.*,onboarding.state as onboarding_state,onboarding.billing_confirmed_at,
      onboarding.completed_at,onboarding.completion_evidence from member_lifecycle lifecycle
      join member_onboardings onboarding on onboarding.member_id=lifecycle.member_id where lifecycle.member_id=$1`,[who.member])).rows[0];
    const due=async(engine=db)=> (await (await billingFor(sqlFor(engine))).listMembershipPrepaymentsDue({now:new Date(Date.now()),livemode:false})).some(row=>row.reservationId===who.reservationId);
    const sourceEventId='prepaid_reconcile:00000000-0000-4000-8000-000000000001';
    const reconcile=engine=>billing.updateMemberBillingState(sqlFor(engine),{memberId:who.member,sourceEventId,eventCreated:Math.floor(Date.now()/1000),state:'active'});
    const rollback=Symbol('rollback');
    const isolated=async fn=>{try{await db.transaction(async engine=>{await fn(engine);throw rollback;});}catch(error){if(error!==rollback)throw error;}};
    assert.equal((await db.query('select private.ruined_member_paid_reservation($1) reservation',[who.member])).rows[0].reservation,who.reservationId);
    await t.test('paid future cohort is not administrative activation',()=>isolated(async engine=>{
      await reconcile(engine);assert.equal((await current(engine)).onboarding_state,'in_progress');assert.equal((await current(engine)).billing_confirmed_at,null);
    }));
    clock(new Date(Date.parse(schedule.serviceStartsAt)+1000).toISOString());
    await tx(sql=>billing.recordMembershipPrepayment(sql,{...who.input,verifiedAt:new Date(Date.now())}));
    await commercial.activateCommercialMembership({reservationId:who.reservationId,stripeSubscriptionId:who.sub});
    // Reproduce the already-activated member left behind by the old worker.
    await db.query("update ruined_members set membership_state='active' where id=$1",[who.member]);
    await db.query("update member_lifecycle set billing_state='active' where member_id=$1",[who.member]);
    clock(new Date(Date.parse(schedule.serviceStartsAt)+10*60_000).toISOString());
    assert.equal(await due(),true,'activated, funded, complete intake needs a provider revalidation pass');
    assert.equal((await billing.listMembershipPrepaymentsDue({now:new Date(Date.now()),livemode:true})).some(row=>row.reservationId===who.reservationId),false,'mode filter is preserved');
    const blocked=[
      ['partial refund',"update stripe_membership_prepaid_proofs set refund_state='partial',amount_refunded=100 where reservation_id=$1",who.reservationId],
      ['payment under review',"update stripe_membership_prepaid_proofs set refund_state='review_required',review_reason='fixture_review' where reservation_id=$1",who.reservationId],
      ['unpaid original invoice',"update stripe_invoices set stripe_status='open' where id=$1",who.invoice],
      ['canceled subscription',"update stripe_subscriptions set stripe_status='canceled' where id=$1",who.sub],
      ['effective subscription cancellation',"update stripe_subscriptions set cancel_at=now()-interval '1 second' where id=$1",who.sub],
      ['suspended account',"update member_lifecycle set account_state='suspended' where member_id=$1",who.member],
      ['paused membership',"update member_lifecycle set standing_state='paused' where member_id=$1",who.member],
      ['effective membership cancellation',"update member_lifecycle set standing_state='cancellation_requested',cancellation_effective_at=now()-interval '1 second' where member_id=$1",who.member],
      ['revoked member role',"update platform_role_grants set revoked_at=now() where auth_user_id=$1 and role_slug='member'",who.auth],
      ['unverified member email',"update person_email_addresses set verification_state='unverified',verified_at=null where person_id=$1",who.person],
    ];
    for(const [name,query,value] of blocked)await t.test(name,()=>isolated(async engine=>{
      await engine.query(query,[value]);await reconcile(engine);
      const after=await current(engine);assert.equal(after.onboarding_state,'in_progress');assert.equal(after.billing_confirmed_at,null);
      assert.equal(after.program_state,'prospect');assert.equal(after.administrative_onboarding_state,'in_progress');
    }));
    for(const field of ['profile_completed_at','agreement_completed_at'])await t.test(`missing ${field} remains incomplete`,()=>isolated(async engine=>{
      await engine.query(`update member_onboardings set ${field}=null where member_id=$1`,[who.member]);
      await reconcile(engine);assert.equal((await current(engine)).onboarding_state,'in_progress');
      assert.equal(await due(engine),false,'unfinished intake must not become a permanent repair candidate');
    }));
    await t.test('expired prepaid coverage requires a current paid renewal',async()=>{
      const activeClock=Date.now();clock(new Date(Date.parse(schedule.prepaidThrough)+1000).toISOString());
      await isolated(async engine=>{await reconcile(engine);assert.equal((await current(engine)).onboarding_state,'in_progress');});
      clock(new Date(activeClock).toISOString());
    });
    const before=await current(db);
    await tx(sql=>billing.updateMemberBillingState(sql,{memberId:who.member,sourceEventId,eventCreated:Math.floor(Date.now()/1000),state:'active'}));
    const completed=await current(db);
    assert.equal(completed.onboarding_state,'completed');assert.ok(completed.billing_confirmed_at);assert.ok(completed.completed_at);
    assert.equal(completed.administrative_onboarding_state,'completed');assert.equal(completed.program_state,'onboarding');assert.equal(completed.standing_state,'active');
    assert.equal(completed.account_state,before.account_state);assert.equal(completed.foundations_state,before.foundations_state);
    assert.equal(completed.completion_evidence.source_event_id,sourceEventId);
    assert.equal(policy.memberCan(policy.deriveMemberAccessPolicy({accountState:completed.account_state,billingState:completed.billing_state,
      administrativeOnboardingState:completed.administrative_onboarding_state,programState:completed.program_state,standingState:completed.standing_state}), 'foundations.write'),true);
    assert.equal((await db.query('select count(*) from stripe_webhook_events where event_id=$1',[sourceEventId])).rows[0].count,0,'synthetic reconciliations never become signed webhook evidence');
    assert.equal(await due(),false,'successful completion removes the repair from the bounded worker queue');
    const history=(await db.query('select count(*) from member_state_history where member_id=$1',[who.member])).rows[0].count;
    await tx(sql=>billing.updateMemberBillingState(sql,{memberId:who.member,sourceEventId,eventCreated:Math.floor(Date.now()/1000),state:'active'}));
    assert.equal((await db.query('select count(*) from member_state_history where member_id=$1',[who.member])).rows[0].count,history,'replay does not duplicate lifecycle history');
    assert.equal((await current(db)).completed_at.getTime(),completed.completed_at.getTime());
    Date.now=realNow;
  });
});
