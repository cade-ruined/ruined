import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import { parse } from "parse5";
import { loadPGliteForSchemaChecks } from "../scripts/check-support-schema.mjs";
import { taggedSqlBridge } from "./helpers/postgres-fragments.mjs";

async function load(path,dependencies={}) {
  const source=await readFile(new URL(`../${path}`,import.meta.url),"utf8");
  const output=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  const loaded={exports:{}};
  new Function("require","module","exports",output)(name=>{
    assert.ok(name in dependencies,`Unexpected dependency: ${name}`);return dependencies[name];
  },loaded,loaded.exports);
  return loaded.exports;
}
const pricingConfirmation=await load("src/lib/membership/registration-pricing-confirmation.ts");
const schedules=await load("src/lib/membership/foundations-schedule.ts");
const paidConfirmation=await load("src/lib/membership/registration-paid-confirmation.ts", {"./foundations-schedule":schedules});
const profileReadyEmail=await load("src/lib/membership/profile-ready-email.ts");
const email=await load("src/lib/membership/registration-email.ts", {
  "./registration-pricing-confirmation":pricingConfirmation,"./registration-paid-confirmation":paidConfirmation,
  "./profile-ready-email":profileReadyEmail,
});
const consentModel=await load("src/lib/membership/member-communication-preferences-model.ts");
const smsConsent=await load("src/lib/membership/member-sms-consent.ts",{"./member-communication-preferences-model":consentModel});
const preferences=await load("src/lib/membership/member-communication-preferences.ts",{"server-only":{},"node:crypto":crypto,
  "./member-communication-preferences-model":consentModel,"./member-sms-consent":smsConsent});
const foundationsCall={startsAt:schedules.foundationsBillingScheduleForMonth("2026-11","monthly").callStartsAt[0],timeZone:"America/Denver"};
const confirmedFoundingPricing = {confirmed:true,awardedAt:"2026-10-02T18:00:00.000Z",
  monthlyAmountCents:34900,annualAmountCents:349000,currency:"usd"};
const confirmedPaidMembership = {
  offerId:"founding_individual_monthly",billingPlan:"monthly",amountPaidCents:37518,duesAmountCents:34900,currency:"usd",
  paidAt:"2026-10-06T18:00:00.000Z",billingSchedule:schedules.foundationsBillingScheduleForMonth("2026-11","monthly"),
  agreementVersion:"ruined_membership-v3",initialTermAmountCents:418800,buyoutCapCents:150000,isPayer:true,
};

test("welcome and profile-ready messages preserve their authored palette instead of requesting client recoloring",()=>{
  const input={foundationsCall,memberName:"Alex",siteUrl:new URL("https://members.example.test")};
  for(const variant of [
    {kind:"welcome",completionBasis:"saved_card",foundingPricing:confirmedFoundingPricing},
    {kind:"welcome",completionBasis:"paid_membership",paidMembership:confirmedPaidMembership},
    {kind:"welcome",completionBasis:"complimentary"},
    {kind:"profile_ready",completionBasis:"saved_card"},
  ]) {
    const {html}=email.createRegistrationEmail({...input,...variant});
    const nodes=[];
    function visit(node) {nodes.push(node);for(const child of node.childNodes??[])visit(child);}
    visit(parse(html));
    for(const [name,content] of [["color-scheme","light only"],["supported-color-schemes","light"]]) {
      const matching=nodes.filter(node=>node.tagName==="meta"&&node.attrs.some(attribute=>attribute.name==="name"&&attribute.value===name));
      assert.equal(matching.length,1,`${variant.kind}: exactly one ${name}`);
      assert.equal(matching[0].attrs.find(attribute=>attribute.name==="content")?.value,content);
      assert.equal(matching[0].parentNode.tagName,"head");
    }
  }
});

test("paid welcome discloses verified payment, exact accepted dates, tax and the full monthly commitment",()=>{
  const result=email.createRegistrationEmail({kind:"welcome",memberName:"Alex",completionBasis:"paid_membership",
    siteUrl:new URL("https://members.example.test"),paidMembership:confirmedPaidMembership,
    foundingPricing:confirmedFoundingPricing});
  for(const output of [result.html,result.text]) {
    for(const pattern of [/\$375\.18 USD paid/,/\$349 membership dues \+ \$26\.18 tax/,
      /November 5, 2026 at 3:00 PM MT/,/November 12, 2026 at 3:00 PM MT/,/November 19, 2026 at 3:00 PM MT/,
      /Monday, November 30, 2026 at 3:00 PM MT/,/Next charge: \$349 USD plus applicable tax on December 5, 2026 at 3:00 PM MT/,
      /11 further monthly installments/,/totaling \$4,188 USD before tax/,/November 5, 2027 at 4:00 PM MT/,
      /full refund of this payment, including tax/,/lower of \$1,500 USD or its remaining unpaid installments/,
      /does not waive its remaining installments/,/renew[s]? monthly at \$349 USD/,/continuously active/,
      /profile opens automatically after verified payment/,/\/membership\/agreement\/ruined_membership-v3/,/\/my\/activate/]) assert.match(output,pattern);
    assert.doesNotMatch(output,/Nothing has been charged|confirm checkout before billing begins|\$0 today|card was saved/);
  }
  assert.equal(result.subject,"Welcome to RU/NED");
  assert.match(result.text,/First, thank you/);
});

test("annual couples receipt and later cohort preserve their accepted amounts, holiday calls and payer responsibility",()=>{
  const paid={...confirmedPaidMembership,offerId:"couple_annual",billingPlan:"annual",duesAmountCents:699000,
    amountPaidCents:699000,initialTermAmountCents:699000,isPayer:false,
    billingSchedule:schedules.foundationsBillingScheduleForMonth("2026-12","annual","foundations-prepaid-v1")};
  const result=email.createRegistrationEmail({kind:"welcome",memberName:"Alex",completionBasis:"paid_membership",
    siteUrl:new URL("https://members.example.test"),paidMembership:paid});
  assert.match(result.text,/\$6,990 USD paid/);
  assert.match(result.text,/both named adults/);
  assert.match(result.text,/Your partner authorized and manages the couples payment/);
  assert.match(result.text,/does not create a separate charge for you/);
  assert.match(result.text,/Wednesday, December 30, 2026 at 3:00 PM MT/);
  assert.match(result.text,/See you December 3/);
  assert.match(result.text,/initial 12-month commitment is paid in full/);
  assert.match(result.text,/Next charge: \$6,990 USD plus applicable tax on December 3, 2027/);
  assert.match(result.text,/Renews annually/);
  assert.doesNotMatch(result.text,/November 5|11 further|\$1,500|Founding rate/);
  const ready=email.createRegistrationEmail({kind:"profile_ready",memberName:"Alex",completionBasis:"paid_membership",
    siteUrl:new URL("https://members.example.test")});
  assert.match(ready.text,/does not authorize a new charge/);
  assert.doesNotMatch(ready.text,/Paid membership begins only|future paid membership requires/);
});

test("paid welcome fails closed without immutable complete payment evidence",()=>{
  for(const payment of [null,{...confirmedPaidMembership,amountPaidCents:0},
    {...confirmedPaidMembership,currency:"eur"},{...confirmedPaidMembership,duesAmountCents:NaN},
    {...confirmedPaidMembership,initialTermAmountCents:49900},
    {...confirmedPaidMembership,billingSchedule:{...confirmedPaidMembership.billingSchedule,nextChargeAt:"2026-11-01T00:00:00.000Z"}},
    {...confirmedPaidMembership,paidAt:confirmedPaidMembership.billingSchedule.cutoffAt},
    {...confirmedPaidMembership,agreementVersion:'evil"><script>'},
  ]) assert.throws(()=>email.createRegistrationEmail({kind:"welcome",memberName:"Alex",completionBasis:"paid_membership",
    siteUrl:new URL("https://members.example.test"),paidMembership:payment}),/paid_registration_receipt_unavailable/);
});

test("welcome confirms only a persisted paid-path founding rate with explicit no-charge terms",()=>{
  const input={foundationsCall,kind:"welcome",memberName:"Alex",completionBasis:"saved_card",siteUrl:new URL("https://members.example.test")};
  const founding=email.createRegistrationEmail({...input,foundingPricing:confirmedFoundingPricing});
  for (const output of [founding.html,founding.text]) {
    assert.match(output,/Your Founding rate is locked in/);
    assert.match(output,/\$349\/month/);
    assert.match(output,/\$3,490\/year with annual billing/);
    assert.match(output,/Individual membership/);
    assert.match(output,/applicable tax added at checkout/);
    assert.match(output,/Nothing has been charged/);
    assert.match(output,/confirm checkout before billing begins/);
    assert.match(output,/continuously active/);
    assert.match(output,/rejoining requires a new eligibility check/);
  }
  for (const override of [
    {foundingPricing:null}, {foundingPricing:{...confirmedFoundingPricing,confirmed:false}},
    {foundingPricing:{...confirmedFoundingPricing,monthlyAmountCents:NaN}},
    {foundingPricing:confirmedFoundingPricing,completionBasis:"complimentary"},
    {foundingPricing:confirmedFoundingPricing,kind:"profile_ready"},
  ]) {
    const result=email.createRegistrationEmail({...input,...override});
    assert.doesNotMatch(result.html+result.text,/Founding rate is locked|\$349/);
  }
});

test("visual emails use the supplied welcome letter, escape identity, and preserve the separate profile-ready message",async()=>{
  const input={foundationsCall,kind:"welcome",memberName:'Alex <script> & "Friend"',completionBasis:"saved_card",siteUrl:new URL("https://members.example.test")};
  const result=email.createRegistrationEmail(input);
  assert.match(result.html,/Alex &lt;script&gt; &amp; &quot;Friend&quot;/);
  assert.doesNotMatch(result.html,/<script>/);
  assert.equal(result.subject,"Welcome to RU/NED");
  assert.match(result.text,/Alex <script> & "Friend", you’re in\./);
  assert.match(result.text,/First, thank you\./);
  assert.match(result.html,/<strong>Your first Foundations call is November 5, 2026 at 3:00 PM MT\.<\/strong>/);
  assert.match(result.html,/begins with <strong>Foundations<\/strong>/);
  assert.match(result.text,/including onboarding, access, reminders, and details for your first call/);
  assert.match(result.text,/See you November 5\.\n\nTyler, Libby, Cade & Mitch\nRU\/NED\nAfter the fear\n/);
  assert.doesNotMatch(result.html,/<h1\b/);
  assert.ok(result.text.startsWith('Alex <script> & "Friend", you’re in.'));
  assert.match(result.html,/first-thank-you-cadehandy2.png" width="250" alt="First, thank you\."/);
  assert.match(result.html,/after-the-fear-cadehandy2.png" width="220" alt="After the fear"/);
  assert.match(result.html,/<strong>Tyler, Libby, Cade &amp; Mitch<\/strong><\/p><\/div><\/div><img src="https:\/\/members.example.test\/ruined-wordmark-email-bone.png"/);
  const newEmphasis="We know where we’re going. And some of what we build along the way will exist because of the people who walk through the door and help shape it.";
  assert.ok(result.html.includes(`We have a lot we want to build with RU/NED. <strong>${newEmphasis}</strong>`));
  assert.ok(result.text.includes(newEmphasis));
  assert.doesNotMatch(result.text,/Some of it we already know|help shape what comes next/);
  assert.match(result.html,/background="https:\/\/members.example.test\/membership\/design\/printers-ink.jpg"/);
  assert.doesNotMatch(result.text,/View your registration|Your card was saved|profile is now open/);
  assert.match(result.html,/src="https:\/\/members.example.test\/ruined-wordmark-email-bone.png"/);
  assert.match(result.html,/src="https:\/\/members.example.test\/membership\/card\/share\/invitation-spin-v1.jpg"/);
  const personalized=email.createRegistrationEmail({...input,invitationImageSrc:"cid:ruined-invitation"});
  assert.match(personalized.html,/src="cid:ruined-invitation"/);
  assert.equal(personalized.text,result.text,"the invitation image does not alter the approved welcome letter");
  for(const asset of ["ruined-wordmark-email-bone.png","membership/card/share/invitation-spin-v1.jpg","membership/design/printers-ink.jpg","membership/email/first-thank-you-cadehandy2.png","membership/email/after-the-fear-cadehandy2.png"]) {
    assert.ok((await readFile(new URL(`../public/${asset}`,import.meta.url))).length>0);
  }
  const complimentary=email.createRegistrationEmail({...input,completionBasis:"complimentary"});
  assert.deepEqual(complimentary,result,"the same welcome letter reaches paid-path and complimentary registrations");
  const ready=email.createRegistrationEmail({...input,kind:"profile_ready"});
  assert.match(ready.html,/profile-guide\/profile.jpg/);
  assert.match(ready.text,/profile is now open/);
  assert.doesNotMatch(ready.text,/November 5|First, thank you/);
  assert.match(ready.text,/explicitly confirm activation/);
  assert.match(ready.text,/does not authorize future charges/);
  assert.match(ready.text,/Open your profile: https:\/\/members.example.test\/my/);
  assert.match(ready.text,/After the fear\./);
  assert.match(ready.html,/printers-ink/);
});

test("welcome protects all live ink-background text without blending artwork or the dark-on-yellow price panel",()=>{
  const input={foundationsCall,kind:"welcome",memberName:"Alex",completionBasis:"saved_card",siteUrl:new URL("https://members.example.test"),foundingPricing:confirmedFoundingPricing};
  const {html}=email.createRegistrationEmail(input);
  const attr=(node,name)=>node.attrs?.find(a=>a.name===name)?.value;
  const hasClass=(node,name)=>attr(node,"class")?.split(/\s+/).includes(name);
  let protectedText=0,images=0,pricingText=0;
  function visit(node,ancestors=[]) {
    const chain=[...ancestors,node];
    const protectedBy=chain.find(n=>hasClass(n,"gmail-blend-difference"));
    const pricing=chain.some(n=>attr(n,"bgcolor")==="#ffca2c");
    if(node.tagName==="img") {
      images++;
      assert.equal(protectedBy,undefined,"preserve the exact invitation, wordmark, and handwriting image colors");
    }
    if(node.nodeName==="#text" && node.value.trim() && chain.some(n=>n.tagName==="td")) {
      if(pricing) {
        pricingText++;
        assert.equal(protectedBy,undefined,"dark pricing text must not be forced white");
      } else {
        protectedText++;
        assert.ok(protectedBy,`Unprotected ink-background text: ${node.value}`);
        assert.ok(chain.some(n=>hasClass(n,"gmail-blend-screen")));
      }
    }
    if(hasClass(node,"gmail-blend-screen") || hasClass(node,"gmail-blend-difference")) {
      assert.doesNotMatch(attr(node,"style")??"",/background/,"black layers must never leak into clients that strip the Gmail CSS");
    }
    for(const child of node.childNodes??[])visit(child,chain);
  }
  visit(parse(html));
  assert.ok(protectedText>15);
  assert.equal(images,5);
  assert.ok(pricingText>=6);
  assert.match(html,/u \+ \.ruined-email \.gmail-blend-screen\{background:#000;mix-blend-mode:screen\}/);
  assert.match(html,/u \+ \.ruined-email \.gmail-blend-difference\{background:#000;mix-blend-mode:difference\}/);
  assert.match(html,/linear-gradient\(#10100f,#10100f\)/,"retain dark fallback when remote texture is blocked");
  assert.match(html,/linear-gradient\(#a83329,#a83329\)/,"preserve the red callout behind protected light text");
  assert.match(email.createRegistrationEmail({...input,kind:"profile_ready"}).html,/gmail-blend/);
});

test("profile release teaches the actual first-visit routes and public/private boundary with three demo screenshots",()=>{
  const result=email.createRegistrationEmail({kind:"profile_ready",memberName:"Alex",completionBasis:"complimentary",siteUrl:new URL("https://members.example.test")});
  const nodes=[];
  function visit(node){nodes.push(node);for(const child of node.childNodes??[])visit(child);}
  visit(parse(result.html));
  const attr=(node,name)=>node.attrs?.find(a=>a.name===name)?.value;
  const screenshots=nodes.filter(node=>node.tagName==="img"&&attr(node,"src")?.includes("/profile-guide/"));
  assert.deepEqual(screenshots.map(node=>attr(node,"src")),["profile","timeline","calendar"].map(name=>`https://members.example.test/membership/email/profile-guide/${name}.jpg`));
  for(const screenshot of screenshots) assert.ok(attr(screenshot,"alt")?.startsWith("Demo "));
  for(const path of ["/my","/my/profile","/my#journal","/my/timeline/new","/my/experiences","/my/foundations","/my/badges"]) {
    assert.ok(nodes.some(node=>node.tagName==="a"&&attr(node,"href")===`https://members.example.test${path}`),path);
    assert.ok(result.text.includes(`https://members.example.test${path}`),`${path}: plain-text alternative`);
  }
  for(const wording of ["Journal is private.","Timeline is public.","Check Add to Timeline only when", "Go deeper is optional", "it’s permanent", "attend your first Foundations or Membership call", "Screenshots show a demonstration profile", "does not start paid billing"]) assert.ok(result.text.includes(wording),wording);
  assert.doesNotMatch(result.html+result.text,/invitation-spin|November 5|your Circle is ready\./);
  assert.ok(Buffer.byteLength(result.html)<100_000,"keep the guide below Gmail clipping size");
});

test("profile release protects live text in Gmail without recoloring screenshots, logo or yellow controls",()=>{
  const {html}=email.createRegistrationEmail({kind:"profile_ready",memberName:"Alex",completionBasis:"complimentary",siteUrl:new URL("https://members.example.test")});
  const attr=(node,name)=>node.attrs?.find(a=>a.name===name)?.value;
  const hasClass=(node,name)=>attr(node,"class")?.split(/\s+/).includes(name);
  let protectedText=0,images=0,buttons=0;
  function visit(node,ancestors=[]){
    const chain=[...ancestors,node];
    const blended=chain.some(n=>hasClass(n,"gmail-blend-difference"));
    const yellow=chain.some(n=>attr(n,"bgcolor")==="#ffca2c");
    if(node.tagName==="img"){images++;assert.equal(blended,false,"screenshots and identity artwork preserve their colors");}
    if(node.nodeName==="#text"&&node.value.trim()&&chain.some(n=>n.tagName==="td")) {
      if(yellow){buttons++;assert.equal(blended,false);}
      else{protectedText++;assert.equal(blended,true,node.value);assert.ok(chain.some(n=>hasClass(n,"gmail-blend-screen")));}
    }
    for(const child of node.childNodes??[])visit(child,chain);
  }
  visit(parse(html));
  assert.equal(images,8);
  assert.equal(buttons,2);
  assert.ok(protectedText>20);
  assert.match(html,/linear-gradient\(#10100f,#10100f\)/);
  assert.match(html,/u \+ \.ruined-email \.gmail-blend-difference\{background:#000;mix-blend-mode:difference\}/);
});

test("editing profile-release copy cannot remove the guide, privacy notice, access links or billing notice",()=>{
  const result=email.createRegistrationEmail({kind:"profile_ready",memberName:'Alex <script> & "Friend"',completionBasis:"saved_card",siteUrl:new URL("https://members.example.test"),
    templateOverride:{subject:"A place for {{member_name}}",body:"{{member_name}}, come on in.\n\nYour link is {{profile_url}}.\n\n<script>Not executable</script>"}});
  assert.equal(result.subject,'A place for Alex <script> & "Friend"');
  assert.match(result.html,/Alex &lt;script&gt; &amp; &quot;Friend&quot;/);
  assert.doesNotMatch(result.html,/<script>/);
  assert.match(result.html,/&lt;script&gt;Not executable&lt;\/script&gt;/);
  assert.match(result.text,/Your link is https:\/\/members.example.test\/my\./);
  for(const pattern of [/profile-guide\/profile.jpg/,/Journal is private/,/Timeline is public/,/does not authorize future charges/,/Open your profile/]) assert.match(result.html,pattern);
  assert.throws(()=>email.createRegistrationEmail({kind:"profile_ready",memberName:"Alex",completionBasis:"saved_card",siteUrl:new URL("https://members.example.test"),templateOverride:{subject:"Bad {{first_call}}",body:"Hello"}}),/Unsupported registration field/);
});

test("paid receipt also protects its live dates and terms while preserving dark text on the yellow payment panel",()=>{
  const {html}=email.createRegistrationEmail({kind:"welcome",memberName:"Alex",completionBasis:"paid_membership",
    siteUrl:new URL("https://members.example.test"),paidMembership:confirmedPaidMembership});
  const attr=(node,name)=>node.attrs?.find(a=>a.name===name)?.value;
  let protectedText=0,paymentText=0;
  function visit(node,ancestors=[]) {
    const chain=[...ancestors,node];
    const protectedBy=chain.some(n=>attr(n,"class")?.split(/\s+/).includes("gmail-blend-difference"));
    const panel=chain.some(n=>attr(n,"bgcolor")==="#ffca2c");
    if(node.tagName==="img")assert.equal(protectedBy,false);
    if(node.nodeName==="#text"&&node.value.trim()&&chain.some(n=>n.tagName==="td")) {
      if(panel){paymentText++;assert.equal(protectedBy,false);}
      else{protectedText++;assert.equal(protectedBy,true,node.value);}
    }
    for(const child of node.childNodes??[])visit(child,chain);
  }
  visit(parse(html));
  assert.ok(protectedText>30);
  assert.ok(paymentText>=7);
});

async function fixture(t,{kind="welcome",activated=false,basis="saved_card",beforeMigration=false}={}) {
  const PGlite=await loadPGliteForSchemaChecks(),pg=new PGlite();
  const ids=Object.fromEntries(["member","person","auth","message","event"].map(key=>[key,crypto.randomUUID()]));
  const migration=await readFile(new URL("../db/migrations/20260930140000_member_registration_access.sql",import.meta.url),"utf8");
  const tables=["member_registration_access","member_registration_messages"].map(name=>{
    const table=migration.match(new RegExp(`create table public\\.${name} \\([\\s\\S]+?\\n\\);`));
    assert.ok(table,`Missing actual ${name} table`);return table[0];
  }).join("\n");
  const pricingMigration=await readFile(new URL("../db/migrations/20261002140000_registration_founding_pricing.sql",import.meta.url),"utf8");
  const pricingTable=pricingMigration.match(/create table public\.member_registration_pricing_decisions \([\s\S]+?\n\);/);
  assert.ok(pricingTable,"Missing actual registration pricing decision table");
  const payloadGuards=migration.slice(migration.indexOf("create function private.ruined_guard_registration_message_payload()"),
    migration.indexOf("create function private.ruined_member_profile_released("));
  assert.match(payloadGuards,/create trigger registration_message_payload_erasure/);
  const paidMigration=await readFile(new URL("../db/migrations/20261006220000_registration_initial_payment.sql",import.meta.url),"utf8");
  const paidPayloadGuard=paidMigration.slice(paidMigration.indexOf("create function private.ruined_guard_registration_message_payment()"),
    paidMigration.indexOf("-- The purchased offer itself"));
  assert.match(paidPayloadGuard,/create trigger registration_message_payment_guard/);
  await pg.exec(`create role anon; create role authenticated; create schema private;
    create table people(id uuid primary key,status text);
    create table ruined_members(id uuid primary key,person_id uuid,email_normalized text,deleted_at timestamptz);
    create table member_lifecycle(member_id uuid primary key,account_state text,standing_state text default 'pre_active',cancellation_effective_at timestamptz);
    create table person_profiles(person_id uuid primary key,display_name text);
    create table person_private_profiles(person_id uuid primary key,legal_name text);
    create table person_email_addresses(id uuid primary key default gen_random_uuid(),person_id uuid,email_normalized text,verification_state text,retired_at timestamptz);
    create table member_personal_invitations(id uuid primary key,member_id uuid,origin text,
      recipient_name text,inviter_name text,inviter_tag text,issued_at timestamptz,expires_at timestamptz,
      accepted_member_id uuid,accepted_at timestamptz);
    create table platform_users(auth_user_id uuid primary key);
    create table member_payment_method_setup_attempts(id uuid primary key);
    create table test_registration_readiness(member_id uuid,ready boolean);
    create function private.ruined_lock_member_complimentary_funding(uuid) returns boolean language sql as 'select true';
    create function private.ruined_member_registration_ready(uuid) returns boolean language sql as
      'select ready from test_registration_readiness where member_id=$1';
    ${tables}
    alter table member_registration_access drop constraint member_registration_access_completion_basis_check;
    alter table member_registration_access add check(completion_basis in ('saved_card','complimentary','paid_membership'));
    alter table member_registration_access add column payment_reservation_id uuid;
    alter table member_registration_messages add column delivery_payment_reservation_id uuid;
    create table membership_commercial_reservations(id uuid primary key,billing_schedule jsonb);
    create function private.ruined_effective_prepaid_schedule(uuid) returns jsonb language sql as
      'select billing_schedule from membership_commercial_reservations where id=$1';
    create table stripe_membership_prepaid_proofs(reservation_id uuid primary key,contract_id uuid,member_id uuid,
      stripe_invoice_id text,amount_paid bigint,dues_amount bigint,currency text);
    create table stripe_membership_commitments(id uuid primary key,terms_snapshot jsonb);
    create table stripe_invoices(id text primary key,paid_at timestamptz);
    create table test_paid_registration_current(member_id uuid primary key,reservation_id uuid,current boolean);
    create function private.ruined_registration_paid_reservation(uuid) returns uuid language sql as
      'select reservation_id from test_paid_registration_current where member_id=$1 and current';
    ${pricingTable[0]}
    create table test_registration_pricing_current(member_id uuid primary key,current boolean);
    create function private.ruined_registration_founding_pricing_is_current(uuid) returns boolean language sql as
      'select coalesce((select current from test_registration_pricing_current where member_id=$1),true)';
    ${payloadGuards}
    ${paidPayloadGuard}
    create table member_consents(id bigint generated always as identity primary key,member_id uuid,consent_type text,
      policy_version text,decision text,source text,actor_auth_user_id uuid,evidence jsonb);
    create table communication_contacts(id uuid primary key default gen_random_uuid(),email_normalized text,delivery_state text);
    create table experiences(id uuid primary key,starts_at timestamptz,ends_at timestamptz,timezone text,visibility text,
      registration_mode text,status text,cancelled_at timestamptz);
    create table experience_registrations(id uuid primary key default gen_random_uuid(),experience_id uuid,member_id uuid,status text,source text);
    create table private.member_email_cadence_event_bindings(experience_id uuid primary key,kind text,track text default 'members',cohort_month text);`);
  const followupMigration=await readFile(new URL("../db/migrations/20261021190000_cade_registration_followup.sql",import.meta.url),"utf8");
  const releaseMigration=await readFile(new URL("../db/migrations/20261103021417_member_paid_profile_release.sql",import.meta.url),"utf8");
  await pg.exec(releaseMigration.slice(0,releaseMigration.indexOf("create function private.ruined_paid_profile_release_ready"))+"commit;");
  await pg.exec(`create table member_complimentary_grants(id uuid primary key);
    create table platform_role_grants(id bigint generated always as identity primary key);`);
  const complimentaryReleaseMigration=await readFile(new URL("../db/migrations/20261104202219_automatic_complimentary_profile_release.sql",import.meta.url),"utf8");
  await pg.exec(complimentaryReleaseMigration.slice(0,complimentaryReleaseMigration.indexOf("create function private.ruined_complimentary_profile_release_ready"))+"commit;");
  if (!beforeMigration) await pg.exec(followupMigration);
  await pg.query("insert into people values($1,'active')",[ids.person]);
  await pg.query("insert into ruined_members values($1,$2,'alex@example.test',null)",[ids.member,ids.person]);
  await pg.query("insert into member_lifecycle(member_id,account_state) values($1,'provisional')",[ids.member]);
  await pg.query("insert into person_profiles values($1,'Alex Rivera')",[ids.person]);
  await pg.query("insert into person_private_profiles values($1,'Alex Rivera')",[ids.person]);
  await pg.query("insert into person_email_addresses(person_id,email_normalized,verification_state) values($1,'alex@example.test','verified')",[ids.person]);
  await pg.query("insert into platform_users values($1)",[ids.auth]);
  await pg.query("insert into test_registration_readiness values($1,true)",[ids.member]);
  await pg.query(`insert into member_registration_access(member_id,registered_at,completion_basis,profile_activated_at,activated_by_auth_user_id)
    values($1,now(),$2,case when $3 then now() else null end,case when $3 then $4::uuid else null end)`,[ids.member,basis,activated,ids.auth]);
  await pg.query("insert into member_registration_messages(id,member_id,kind) values($1,$2,$3)",[ids.message,ids.member,kind]);
  if (beforeMigration) await pg.exec(followupMigration);
  await pg.query("insert into experiences values($1,'2099-11-05T22:00:00Z','2099-11-05T23:30:00Z','America/Denver','invite_only','internal','published',null)",[ids.event]);
  await pg.query("insert into private.member_email_cadence_event_bindings(experience_id,kind) values($1,'foundations_01')",[ids.event]);
  await pg.query("insert into experience_registrations(experience_id,member_id,status,source) values($1,$2,'registered','ops')",[ids.event,ids.member]);
  const consent=async(decision="accepted",destination="alex@example.test")=>pg.query(`insert into member_consents(member_id,consent_type,policy_version,decision,source,actor_auth_user_id,evidence)
    values($1,'communications','member-communications-v1',$2,'member',$3,$4::jsonb)`,[ids.member,decision,ids.auth,JSON.stringify({
      context:"member_communication_preferences_v1",purpose:"membership_updates",channel:"email",destination,requested:decision==="accepted",marketingConsent:false})]);
  await consent();
  const sends=[],responses=[],faults=[],hooks=[],committed=[],rendered=[],providerChecks=[],providerErrors=[],providerSlots=[],slotErrors=[];
  function wrap(client) {
    const sql=taggedSqlBridge((query,params)=>{
      const fault=faults.findIndex(pattern=>query.includes(pattern));
      if(fault>=0){faults.splice(fault,1);throw new Error("Injected database failure");}
      return client.query(query,params).then(result=>result.rows);
    });
    sql.json=JSON.stringify;
    sql.begin=async operation=>{
      const result=await client.transaction(tx=>operation(wrap(tx)));
      committed.push((await pg.query("select * from member_registration_messages")).rows);
      const hook=hooks.shift();if(hook) await hook();
      return result;
    };
    return sql;
  }
  const repo=await load("src/lib/membership/registration-message-repository.ts",{
    "server-only":{},"@/lib/database/server":{getApplicationDatabase:()=>wrap(pg)},
    "./foundations-schedule":schedules,"./member-communication-preferences":preferences,
  });
  const worker=await load("src/lib/membership/registration-message-delivery.ts",{
    "server-only":{},"node:crypto":crypto,
    "@/lib/platform/config":{getPlatformConfiguration:()=>({mode:"connected"})},
    "@/lib/communications/member-email-cadence-provider":{assertCadenceRecipientDeliverable:async (email,options)=>{
      providerChecks.push({email,options});const error=providerErrors.shift();if(error)throw error;
    },reserveCadenceProviderSlot:async deadline=>{providerSlots.push({deadline,checks:providerChecks.length,sends:sends.length});const error=slotErrors.shift();if(error)throw error;}},
    "@/lib/support/model":{SUPPORT_EMAIL:"connect@theruinedproject.com"},
    "./registration-email":email,"./registration-message-repository":repo,
    "./registration-invitation-image":{renderRegistrationInvitationHero:async input=>{
      rendered.push(input);return Buffer.from(JSON.stringify(input));
    }},
    resend:{Resend:class{emails={send:async(payload,options)=>{
      const saved=committed.at(-1).find(row=>row.id===options.idempotencyKey.slice("registration:".length));
      assert.ok(saved.first_send_attempt_at,"uncertainty fence committed before send");
      assert.deepEqual(payload,saved.delivery_payload,"identical bytes committed before send");
      sends.push({payload,options});
      const response=responses.shift();if(response instanceof Error)throw response;
      return response?{data:null,error:response}:{data:{id:"provider-accepted"},error:null};
    }};}},
  });
  const settings={NODE_ENV:"test",MEMBER_REGISTRATION_EMAILS_ENABLED:"true",RESEND_API_KEY:"no-network-test-key",
    RESEND_FROM_EMAIL:"Ruined <connect@theruinedproject.com>",NEXT_PUBLIC_SITE_URL:"https://members.example.test"};
  const old=Object.fromEntries(Object.keys(settings).map(key=>[key,process.env[key]]));Object.assign(process.env,settings);
  t.after(async()=>{for(const [key,value] of Object.entries(old)){if(value===undefined)delete process.env[key];else process.env[key]=value;}await pg.close();});
  return {pg,ids,worker,sends,responses,faults,hooks,rendered,consent,providerChecks,providerErrors,providerSlots,slotErrors,
    mature:async()=>{
      await pg.query("update member_registration_messages set sent_at=now()-interval '25 hours' where id=$1",[ids.message]);
      await pg.query("update member_registration_messages set available_at=now()-interval '1 minute' where kind='pre_foundations'");
    },
    followup:async()=>(await pg.query("select * from member_registration_messages where kind='pre_foundations'")).rows[0],
    invite:async ({origin="member",owner=crypto.randomUUID(),recipient="Alex from invitation",inviter="Original Inviter",tag="original",member=ids.member,
      issued="2026-09-01T12:00:00.000Z",expires="2026-09-03T12:00:00.000Z",accepted="2026-09-02T12:00:00.000Z"}={})=>{
      const id=crypto.randomUUID();
      await pg.query(`insert into member_personal_invitations values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [id,owner,origin,recipient,inviter,tag,issued,expires,member,accepted]);
      return id;
    },
    row:async()=>(await pg.query("select * from member_registration_messages where id=$1",[ids.message])).rows[0],
    due:()=>pg.query("update member_registration_messages set available_at=now()-interval '1 minute' where id=$1",[ids.message]),
    activate:()=>pg.query("update member_registration_access set profile_activated_at=now(),activated_by_auth_user_id=$2 where member_id=$1",[ids.member,ids.auth]),
  };
}

async function paidFixture(t,{payment=confirmedPaidMembership,basis="paid_membership",...options}={}) {
  const f=await fixture(t,{...options,basis});
  const addPayment=async payment=>{
  const reservation=crypto.randomUUID(),contract=crypto.randomUUID(),invoice=`in_${crypto.randomUUID()}`;
  await f.pg.query("insert into membership_commercial_reservations values($1,$2::jsonb)",[reservation,JSON.stringify(payment.billingSchedule)]);
  await f.pg.query("insert into stripe_membership_commitments values($1,$2::jsonb)",[contract,JSON.stringify({
    offerId:payment.offerId,billingPlan:payment.billingPlan,agreementVersion:payment.agreementVersion,
    totalInitialDues:payment.initialTermAmountCents,buyoutCap:payment.buyoutCapCents,
  })]);
  await f.pg.query("insert into stripe_invoices values($1,$2)",[invoice,payment.paidAt]);
  await f.pg.query("insert into stripe_membership_prepaid_proofs values($1,$2,$3,$4,$5,$6,$7)",
    [reservation,contract,payment.isPayer ? f.ids.member : crypto.randomUUID(),invoice,payment.amountPaidCents,payment.duesAmountCents,payment.currency]);
  await f.pg.query("insert into test_paid_registration_current values($1,$2,true) on conflict(member_id) do update set reservation_id=excluded.reservation_id,current=true",[f.ids.member,reservation]);
  return {reservation,contract};
  };
  const {reservation,contract}=await addPayment(payment);
  if (basis === "paid_membership") await f.pg.query("update member_registration_access set payment_reservation_id=$1 where member_id=$2",[reservation,f.ids.member]);
  return {...f,reservation,contract,addPayment};
}

test("legacy profile-ready email recognizes later verified payment without changing completion history or sending a receipt",async t=>{
  const f=await paidFixture(t,{basis:"saved_card",kind:"profile_ready",activated:true});
  const before=(await f.pg.query("select * from member_registration_access where member_id=$1",[f.ids.member])).rows[0];
  assert.equal(before.completion_basis,"saved_card");assert.equal(before.payment_reservation_id,null);
  assert.equal((await f.worker.processRegistrationMessageBatch()).sent,1);
  for(const output of [f.sends[0].payload.text,f.sends[0].payload.html]) {
    assert.match(output,/does not authorize a new charge/);
    assert.match(output,/terms you already accepted/);
    assert.doesNotMatch(output,/Paid membership begins only|future paid membership requires|\$375|first payment is confirmed/);
  }
  assert.deepEqual((await f.pg.query("select * from member_registration_access where member_id=$1",[f.ids.member])).rows[0],before);
  assert.equal((await f.row()).delivery_payment_reservation_id,null,"profile access is not a new paid receipt");
  assert.equal((await f.worker.processRegistrationMessageBatch()).claimed,0);
});

test("legacy profile-ready message requires current payment proof before using accepted-billing wording",async t=>{
  const f=await paidFixture(t,{basis:"saved_card",kind:"profile_ready",activated:true});
  await f.pg.query("update test_paid_registration_current set current=false");
  assert.equal((await f.worker.processRegistrationMessageBatch()).sent,1);
  assert.match(f.sends[0].payload.text,/Paid membership begins only after/);
  assert.doesNotMatch(f.sends[0].payload.text,/terms you already accepted/);
});

test("later payment does not replace an original saved-card welcome with a paid receipt",async t=>{
  const f=await paidFixture(t,{basis:"saved_card"});
  assert.equal((await f.worker.processRegistrationMessageBatch()).sent,1);
  assert.deepEqual(f.sends[0].payload.text,email.createRegistrationEmail({kind:"welcome",memberName:"Alex Rivera",
    completionBasis:"saved_card",foundationsCall,siteUrl:new URL("https://members.example.test")}).text);
  assert.equal((await f.row()).delivery_payment_reservation_id,null);
  assert.equal((await f.worker.processRegistrationMessageBatch()).claimed,0);
});

test("paid welcome uses the bound proof once, never today's catalog or saved-card founding copy",async t=>{
  const f=await paidFixture(t);
  await f.invite();
  assert.equal((await f.worker.processRegistrationMessageBatch()).sent,1);
  assert.match(f.sends[0].payload.text,/\$375\.18 USD paid/);
  assert.match(f.sends[0].payload.text,/November 30/);
  assert.doesNotMatch(f.sends[0].payload.text,/Nothing has been charged/);
  assert.equal(f.rendered.length,1);
  assert.equal((await f.worker.processRegistrationMessageBatch()).claimed,0);
});

test("automatic payment release preserves the receipt and sends profile access once",async t=>{
  const f=await paidFixture(t);
  await f.pg.query("update member_registration_access set profile_activated_at=now(),profile_payment_reservation_id=$2 where member_id=$1",[f.ids.member,f.reservation]);
  await f.pg.query("insert into member_registration_messages(member_id,kind) values($1,'profile_ready')",[f.ids.member]);
  assert.equal((await f.worker.processRegistrationMessageBatch()).sent,2);
  assert.equal(f.sends.filter(send=>send.payload.text.includes("$375.18 USD paid")).length,1);
  assert.equal(f.sends.filter(send=>send.payload.subject==="Your Ruined profile is ready").length,1);
  assert.match(f.sends.find(send=>send.payload.text.includes("$375.18 USD paid")).payload.text,/profile opens automatically after verified payment/);
  assert.equal((await f.worker.processRegistrationMessageBatch()).claimed,0);
});

test("automatic complimentary and operator release preserve welcome and send profile access once",async t=>{
  for(const operator of [false,true]){
    const f=await fixture(t,{basis:"complimentary"});
    const grant=operator
      ? (await f.pg.query("insert into platform_role_grants default values returning id")).rows[0].id
      : crypto.randomUUID();
    if(!operator)await f.pg.query("insert into member_complimentary_grants(id) values($1)",[grant]);
    await f.pg.query(`update member_registration_access set profile_activated_at=now(),${operator?"profile_operator_grant_id":"profile_complimentary_grant_id"}=$2 where member_id=$1`,[f.ids.member,grant]);
    await f.pg.query("insert into member_registration_messages(member_id,kind) values($1,'profile_ready')",[f.ids.member]);
    assert.equal((await f.worker.processRegistrationMessageBatch()).sent,2);
    assert.equal(f.sends.filter(send=>send.payload.subject==="Welcome to RU/NED").length,1);
    assert.equal(f.sends.filter(send=>send.payload.subject==="Your Ruined profile is ready").length,1);
    assert.equal((await f.worker.processRegistrationMessageBatch()).claimed,0);
  }
});

test("paid welcome waits for exact current proof and checks it again immediately before sending",async t=>{
  const f=await paidFixture(t);
  await f.pg.query("update test_paid_registration_current set current=false");
  assert.equal((await f.worker.processRegistrationMessageBatch()).deferred,1);
  assert.equal((await f.row()).attempts,0);
  assert.equal(f.sends.length,0);
  await f.pg.query("update test_paid_registration_current set current=true");
  await f.due();
  f.hooks.push(()=>f.pg.query("update test_paid_registration_current set current=false"));
  assert.equal((await f.worker.processRegistrationMessageBatch()).manualReview,1);
  assert.equal(f.sends.length,0,"a refund/cancellation between preparation and delivery must not announce payment");
  assert.equal((await f.row()).last_error,"paid_receipt_changed_requires_review");
});

test("an unprepared paid welcome follows a new verified cohort after refund and rejoin",async t=>{
  const f=await paidFixture(t);
  await f.pg.query("update test_paid_registration_current set current=false");
  assert.equal((await f.worker.processRegistrationMessageBatch()).deferred,1);
  const later={...confirmedPaidMembership,billingSchedule:schedules.foundationsBillingScheduleForMonth("2026-12","monthly")};
  const replacement=await f.addPayment(later);
  await f.due();
  assert.equal((await f.worker.processRegistrationMessageBatch()).sent,1);
  assert.match(f.sends[0].payload.text,/Your first Foundations call is December 3/);
  assert.doesNotMatch(f.sends[0].payload.text,/Your first Foundations call is November 5/);
  assert.equal((await f.row()).delivery_payment_reservation_id,replacement.reservation);
  assert.equal((await f.pg.query("select payment_reservation_id from member_registration_access")).rows[0].payment_reservation_id,f.reservation,"Keep original completion history");
  assert.equal((await f.worker.processRegistrationMessageBatch()).claimed,0);
});

test("an uncertain paid welcome is never rewritten or resent for a replacement payment",async t=>{
  const f=await paidFixture(t);
  f.responses.push(new Error("provider outcome unknown"));
  assert.equal((await f.worker.processRegistrationMessageBatch()).failed,1);
  const frozen=await f.row();
  await f.addPayment({...confirmedPaidMembership,billingSchedule:schedules.foundationsBillingScheduleForMonth("2026-12","monthly")});
  await f.due();
  assert.equal((await f.worker.processRegistrationMessageBatch()).manualReview,1);
  assert.equal(f.sends.length,1);
  assert.deepEqual((await f.row()).delivery_payload,frozen.delivery_payload);
  assert.equal((await f.row()).delivery_payment_reservation_id,f.reservation);
  assert.equal((await f.row()).last_error,"paid_receipt_changed_requires_review");
  await assert.rejects(f.pg.query("update member_registration_messages set delivery_payment_reservation_id=$1 where id=$2",
    [crypto.randomUUID(),f.ids.message]),/payment identity is immutable/);
  assert.equal((await f.worker.processRegistrationMessageBatch()).claimed,0);
});

test("fresh paid email bytes cannot be frozen without their verified payment identity",async t=>{
  const f=await paidFixture(t);
  await assert.rejects(f.pg.query("update member_registration_messages set delivery_payload='{}'::jsonb where id=$1",[f.ids.message]),
    /requires its current verified payment identity/);
  assert.equal((await f.row()).delivery_payload,null);
});

test("uncertain paid-welcome retries the same frozen receipt and key without changing payment facts",async t=>{
  const f=await paidFixture(t);
  f.responses.push(new Error("transport lost"));
  assert.equal((await f.worker.processRegistrationMessageBatch()).failed,1);
  await f.pg.query("update person_private_profiles set legal_name='Later edited name'");
  await f.due();
  assert.equal((await f.worker.processRegistrationMessageBatch()).sent,1);
  assert.deepEqual(f.sends[0],f.sends[1]);
  assert.equal((await f.worker.processRegistrationMessageBatch()).claimed,0);
});

test("welcome uses canonical verified identity and sends once; duplicate enqueue is rejected",async t=>{
  const f=await fixture(t);
  assert.equal((await f.worker.processRegistrationMessageBatch(10,{memberId:f.ids.member})).sent,1);
  assert.equal(f.sends[0].payload.to,"alex@example.test");
  assert.equal(f.sends[0].options.idempotencyKey,`registration:${f.ids.message}`);
  assert.equal((await f.row()).status,"sent");
  assert.equal((await f.row()).provider_message_id,"provider-accepted");
  assert.equal((await f.worker.processRegistrationMessageBatch()).claimed,0);
  await assert.rejects(f.pg.query("insert into member_registration_messages(member_id,kind) values($1,'welcome')",[f.ids.member]),/unique/);
});

test("welcome reads the recorded founding decision and preserves its confirmation on an uncertain retry",async t=>{
  const f=await fixture(t);
  await f.pg.query(`insert into member_registration_pricing_decisions(member_id,person_id,registered_at,
    completion_basis,founding_eligible,occupied_count_at_decision,monthly_amount_cents,annual_amount_cents)
    values($1,$2,now(),'saved_card',true,49,34900,349000)`,[f.ids.member,f.ids.person]);
  f.responses.push(new Error("transport lost"));
  assert.equal((await f.worker.processRegistrationMessageBatch()).failed,1);
  assert.match(f.sends[0].payload.html,/Your Founding rate is locked in/);
  assert.match(f.sends[0].payload.text,/\$349\/month/);
  await f.pg.query("insert into test_registration_pricing_current values($1,false)",[f.ids.member]);
  await f.due();
  assert.equal((await f.worker.processRegistrationMessageBatch()).sent,1);
  assert.deepEqual(f.sends[0],f.sends[1],"an uncertain send retries the exact confirmed payload and idempotency key");
});

test("a lapsed pricing decision is not newly confirmed in a welcome message",async t=>{
  const f=await fixture(t);
  await f.pg.query(`insert into member_registration_pricing_decisions(member_id,person_id,registered_at,
    completion_basis,founding_eligible,occupied_count_at_decision,monthly_amount_cents,annual_amount_cents)
    values($1,$2,now(),'saved_card',true,10,34900,349000)`,[f.ids.member,f.ids.person]);
  await f.pg.query("insert into test_registration_pricing_current values($1,false)",[f.ids.member]);
  assert.equal((await f.worker.processRegistrationMessageBatch()).sent,1);
  assert.doesNotMatch(f.sends[0].payload.html+f.sends[0].payload.text,/Founding rate is locked|\$349/);
});

test("welcome card uses the original accepted invitation, not a current profile or newer invitation",async t=>{
  const f=await fixture(t),owner=crypto.randomUUID();
  await f.invite({owner});
  await f.invite({recipient:"New unaccepted request",accepted:null});
  await f.invite({recipient:"Another member's private card",member:crypto.randomUUID(),accepted:"2026-08-01T12:00:00.000Z"});
  await f.invite({recipient:"Later accepted card",accepted:"2026-09-03T12:00:00.000Z"});
  await f.pg.query("update person_profiles set display_name='Current profile name'");
  assert.equal((await f.worker.processRegistrationMessageBatch()).sent,1);
  assert.equal(f.rendered.length,1);
  assert.deepEqual(f.rendered[0],{
    recipientName:"Alex from invitation",inviterName:"Original Inviter",inviterTag:"original",invitationSource:"member",
    issuedAt:"2026-09-01T12:00:00.000Z",expiresAt:"2026-09-03T12:00:00.000Z",
    wearSeed:crypto.createHash("sha256").update(`ruined-invitation:${owner}`).digest("hex").slice(0,24),
  });
  const [attachment]=f.sends[0].payload.attachments;
  assert.equal(attachment.contentId,"ruined-invitation");
  assert.equal(attachment.filename,"your-invitation.jpg");
  assert.deepEqual(JSON.parse(Buffer.from(attachment.content,"base64").toString()),f.rendered[0]);
  assert.match(f.sends[0].payload.html,/src="cid:ruined-invitation"/);
  assert.doesNotMatch(f.sends[0].payload.html,/\/invitation\/[^<\s]*/);
});

test("direct invitation card retains direct attribution and the original issued year/deadline",async t=>{
  const f=await fixture(t);
  await f.invite({origin:"ruined_direct",owner:null,inviter:"Ruined",tag:null,
    issued:"2025-12-31T12:00:00.000Z",expires:"2026-01-02T12:00:00.000Z",accepted:"2026-01-01T12:00:00.000Z"});
  assert.equal((await f.worker.processRegistrationMessageBatch()).sent,1);
  assert.equal(f.rendered[0].invitationSource,"ruined_direct");
  assert.equal(f.rendered[0].inviterName,"The Ruined Project");
  assert.equal(f.rendered[0].issuedAt,"2025-12-31T12:00:00.000Z");
  assert.equal(f.rendered[0].expiresAt,"2026-01-02T12:00:00.000Z");
});

test("generic registration without a personal invitation never invents a sender or attachment",async t=>{
  const f=await fixture(t);
  assert.equal((await f.worker.processRegistrationMessageBatch()).sent,1);
  assert.equal(f.rendered.length,0);assert.equal(f.sends[0].payload.attachments,undefined);
  assert.match(f.sends[0].payload.html,/invitation-spin-v1.jpg/);
});

test("default-off flag leaves queued service messages untouched",async t=>{
  const f=await fixture(t);delete process.env.MEMBER_REGISTRATION_EMAILS_ENABLED;
  const result=await f.worker.processRegistrationMessageBatch();
  assert.equal(result.ready,false);assert.equal(result.claimed,0);assert.equal(f.sends.length,0);
  assert.equal((await f.row()).status,"pending");
});

test("provider success followed by database failure retries identical message and provider key",async t=>{
  const f=await fixture(t);await f.invite();f.faults.push("set status='sent'");
  assert.equal((await f.worker.processRegistrationMessageBatch()).failed,1);
  assert.equal(f.sends.length,1);assert.ok((await f.row()).first_send_attempt_at);
  await f.pg.query("update person_profiles set display_name='A different name'");
  await f.pg.query("delete from member_personal_invitations");
  await f.due();assert.equal((await f.worker.processRegistrationMessageBatch()).sent,1);
  assert.deepEqual(f.sends[0],f.sends[1]);
  assert.equal(f.rendered.length,1,"retry reuses the frozen attachment bytes even when its source is gone");
});

test("already prepared older welcome messages are not rewritten during retry",async t=>{
  const f=await fixture(t);
  const prior={from:"Ruined <connect@theruinedproject.com>",to:"alex@example.test",replyTo:"connect@theruinedproject.com",
    subject:"Original approved email",html:"<p>Original frozen message</p>",text:"Original frozen message"};
  await f.pg.query("update member_registration_messages set delivery_payload=$1::jsonb,first_send_attempt_at=now()",[JSON.stringify(prior)]);
  await f.invite();assert.equal((await f.worker.processRegistrationMessageBatch()).sent,1);
  assert.deepEqual(f.sends[0].payload,prior);assert.equal(f.rendered.length,0);
});

test("uncertain delivery outside provider replay window needs manual review and never resends",async t=>{
  const f=await fixture(t);f.responses.push(new Error("transport lost"));
  await f.worker.processRegistrationMessageBatch();
  await f.pg.query("update member_registration_messages set first_send_attempt_at=now()-interval '24 hours'");
  await f.due();assert.equal((await f.worker.processRegistrationMessageBatch()).manualReview,1);
  assert.equal(f.sends.length,1);assert.equal((await f.row()).status,"manual_review");
});

test("member deletion between preparation and delivery prevents the send",async t=>{
  const f=await fixture(t);f.hooks.push(()=>f.pg.query("update ruined_members set deleted_at=now()"));
  assert.equal((await f.worker.processRegistrationMessageBatch()).deferred,1);
  assert.equal((await f.row()).status,"cancelled");assert.equal((await f.row()).delivery_payload,null);
  assert.equal(f.sends.length,0);
});

test("account erasure scrubs image/email bytes, cancels unsent messages, and preserves delivery history",async t=>{
  const f=await fixture(t);await f.invite();
  assert.equal((await f.worker.processRegistrationMessageBatch()).sent,1);
  const sent=await f.row();assert.ok(sent.delivery_payload.attachments[0].content);
  await assert.rejects(f.pg.query("update member_registration_messages set delivery_payload=null where id=$1",[f.ids.message]),/immutable/);
  await assert.rejects(f.pg.query("update member_registration_messages set delivery_payload='{}'::jsonb where id=$1",[f.ids.message]),/immutable/);
  await assert.rejects(f.pg.query("update member_registration_messages set member_id=$1 where id=$2",[crypto.randomUUID(),f.ids.message]),/cannot change its identity/);
  const unsentId=crypto.randomUUID();
  await f.pg.query(`insert into member_registration_messages(id,member_id,kind,status,attempts,locked_at,lock_token,
    first_send_attempt_at,delivery_payload,last_error) values($1,$2,'profile_ready','sending',2,now(),$3,now(),$4::jsonb,'provider_timeout')`,
    [unsentId,f.ids.member,crypto.randomUUID(),JSON.stringify(sent.delivery_payload)]);
  const unsentBefore=(await f.pg.query("select * from member_registration_messages where id=$1",[unsentId])).rows[0];
  await f.pg.query("update ruined_members set deleted_at=now() where id=$1",[f.ids.member]);
  const erased=await f.row();
  assert.equal(erased.delivery_payload,null);assert.equal(erased.status,"sent");
  for(const key of ["id","member_id","kind","attempts","first_send_attempt_at","sent_at","provider_message_id","created_at"]){
    assert.deepEqual(erased[key],sent[key],`sent ${key} remains auditable`);
  }
  const cancelled=(await f.pg.query("select * from member_registration_messages where id=$1",[unsentId])).rows[0];
  assert.equal(cancelled.delivery_payload,null);assert.equal(cancelled.status,"cancelled");
  assert.equal(cancelled.locked_at,null);assert.equal(cancelled.lock_token,null);assert.equal(cancelled.last_error,"account_deleted");
  assert.equal(cancelled.attempts,2);assert.deepEqual(cancelled.first_send_attempt_at,unsentBefore.first_send_attempt_at);
  assert.equal((await f.worker.processRegistrationMessageBatch()).claimed,0,"deleted message cannot be retried");
  await assert.rejects(f.pg.query("update member_registration_messages set delivery_payload=$1::jsonb where id=$2",
    [JSON.stringify(sent.delivery_payload),f.ids.message]),/deleted account cannot retain/);
  assert.equal((await f.pg.query("select count(*)::integer as total from ruined_members where id=$1 and deleted_at is not null",[f.ids.member])).rows[0].total,1,
    "historical member is retained");
});

test("changed verified recipient cannot receive the frozen message",async t=>{
  const f=await fixture(t);f.hooks.push(async()=>{
    await f.pg.query("update ruined_members set email_normalized='changed@example.test'");
    await f.pg.query("update person_email_addresses set email_normalized='changed@example.test'");
  });
  assert.equal((await f.worker.processRegistrationMessageBatch()).manualReview,1);
  assert.equal(f.sends.length,0);
});

test("profile activation supersedes an unsent waiting-room welcome",async t=>{
  const f=await fixture(t);f.hooks.push(f.activate);
  assert.equal((await f.worker.processRegistrationMessageBatch()).cancelled,1);
  assert.equal(f.sends.length,0);
});

test("withdrawn card consent defers the welcome without consuming attempts; restoration can deliver",async t=>{
  const f=await fixture(t);await f.pg.query("update test_registration_readiness set ready=false");
  assert.equal((await f.worker.processRegistrationMessageBatch()).deferred,1);
  assert.equal((await f.row()).status,"pending");assert.equal((await f.row()).attempts,0);
  assert.equal(f.sends.length,0);assert.equal((await f.row()).first_send_attempt_at,null);
  await f.pg.query("update test_registration_readiness set ready=true");await f.due();
  assert.equal((await f.worker.processRegistrationMessageBatch()).sent,1);
});

test("profile-ready message requires actual activation, and complimentary copy requires no card",async t=>{
  const f=await fixture(t,{kind:"profile_ready",activated:true,basis:"complimentary"});
  await f.invite();
  assert.equal((await f.worker.processRegistrationMessageBatch()).sent,1);
  assert.match(f.sends[0].payload.text,/profile is now open/);
  assert.match(f.sends[0].payload.text,/does not start paid billing/);
  assert.doesNotMatch(f.sends[0].payload.text,/card was saved/);
  assert.equal(f.rendered.length,0);assert.equal(f.sends[0].payload.attachments,undefined);
});

test("a premature profile-ready message and an unverified identity cannot send",async t=>{
  const f=await fixture(t,{kind:"profile_ready"});
  assert.equal((await f.worker.processRegistrationMessageBatch()).cancelled,1);assert.equal(f.sends.length,0);
  await f.pg.query("delete from member_registration_messages where id=$1",[f.ids.message]);
  await f.pg.query("insert into member_registration_messages(id,member_id,kind) values($1,$2,'welcome')",[f.ids.message,f.ids.member]);
  await f.pg.query("update person_email_addresses set verification_state='unverified'");
  assert.equal((await f.worker.processRegistrationMessageBatch()).cancelled,1);assert.equal(f.sends.length,0);
});

test("stale lease can recover; attempts stop at manual review",async t=>{
  const f=await fixture(t);await f.pg.query("update member_registration_messages set status='sending',locked_at=now()-interval '10 minutes',lock_token=$1",[crypto.randomUUID()]);
  assert.equal((await f.worker.processRegistrationMessageBatch()).sent,1);
  await f.pg.query("update member_registration_messages set status='failed',attempts=5,sent_at=null,provider_message_id=null,available_at=now() where id=$1",[f.ids.message]);
  assert.equal((await f.worker.processRegistrationMessageBatch()).manualReview,1);assert.equal(f.sends.length,1);
});

test("email preview is fictional, inert, and not available in production",async()=>{
  let mode="preview";
  const preview=await load("app/api/preview/registration-email/route.ts",{
    "@/lib/platform/config":{getPlatformConfiguration:()=>({mode})},"@/lib/membership/registration-email":email,
    "@/lib/membership/foundations-schedule":schedules,
  });
  const old=process.env.NODE_ENV;process.env.NODE_ENV="test";
  try{
    const response=preview.GET(new Request("http://localhost/api/preview/registration-email?kind=profile_ready&funding=complimentary"));
    assert.equal(response.status,200);assert.match(await response.text(),/Alex Rivera/);
    assert.match(response.headers.get("Content-Security-Policy"),/default-src 'none'/);
    const paid=await preview.GET(new Request("http://localhost/api/preview/registration-email?funding=paid&pricing=founding&cohort=december&format=text")).text();
    assert.match(paid,/\$349 USD paid/);
    assert.match(paid,/December 30, 2026/);
    assert.doesNotMatch(paid,/November 5|Nothing has been charged/);
    mode="connected";assert.equal(preview.GET(new Request("http://localhost/api/preview/registration-email")).status,404);
    mode="preview";process.env.NODE_ENV="production";assert.equal(preview.GET(new Request("http://localhost/api/preview/registration-email")).status,404);
  }finally{if(old===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=old;}
});

test("local email preview assets stay same-origin across localhost and 127.0.0.1 aliases",async()=>{
  const preview=await load("app/api/preview/registration-email/route.ts",{
    "@/lib/platform/config":{getPlatformConfiguration:()=>({mode:"preview"})},"@/lib/membership/registration-email":email,
    "@/lib/membership/foundations-schedule":schedules,
  });
  const old=process.env.NODE_ENV;process.env.NODE_ENV="test";
  try{
    for(const host of ["localhost:3243","127.0.0.1:3243"]){
      for(const kind of ["welcome","profile_ready"]){
        const response=preview.GET(new Request(`http://${host}/api/preview/registration-email?kind=${kind}`));
        const html=await response.text();
        const images=[...html.matchAll(/<img\b[^>]*\bsrc="([^"]+)"/g)].map(match=>match[1]);
        assert.equal(images.length,kind==="welcome"?5:8);
        assert.ok(images.every(source=>source.startsWith("/")&&!source.startsWith("//")),`${host} ${kind} assets must stay same-origin`);
        if(kind==="welcome") {
          assert.ok(images.includes("/api/preview/registration-email/image?source=direct"));
          assert.match(html,/background="\/membership\/design\/printers-ink.jpg"/);
          assert.ok(html.includes("background-image:url('/membership/design/printers-ink.jpg')"));
        } else {
          for(const asset of ["make-it-yours-v2.png","first-words-v2.png","on-the-record-v1.png"]){
            assert.ok(images.includes(`/membership/badges/${asset}`));
          }
        }
        assert.match(response.headers.get("Content-Security-Policy"),/img-src 'self'/);
      }
    }
  }finally{if(old===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=old;}
});

test("preview image is fictional, ignores supplied identity, and cannot render in production or connected mode",async()=>{
  let mode="preview";const rendered=[];
  const preview=await load("app/api/preview/registration-email/image/route.ts",{
    "@/lib/platform/config":{getPlatformConfiguration:()=>({mode})},
    "@/lib/membership/registration-invitation-image":{renderRegistrationInvitationHero:async input=>{
      rendered.push(input);return Buffer.from("fictional-image-bytes");
    }},
  });
  const old=process.env.NODE_ENV;process.env.NODE_ENV="test";
  try{
    const response=await preview.GET(new Request("http://localhost/api/preview/registration-email/image?source=member&recipientName=Private%20Name&inviterName=Injected&token=secret"));
    assert.equal(response.status,200);assert.equal(response.headers.get("Content-Type"),"image/jpeg");
    assert.equal(response.headers.get("Cache-Control"),"private, no-store");
    assert.equal(rendered[0].recipientName,"Alex Rivera");assert.equal(rendered[0].inviterName,"Cade Mangelson");
    assert.equal(rendered[0].inviterTag,"cade");assert.equal(rendered[0].invitationSource,"member");
    assert.equal(rendered[0].expiresAt,null);
    const direct=await preview.GET(new Request("http://localhost/api/preview/registration-email/image"));
    assert.equal(direct.status,200);assert.equal(rendered[1].inviterName,"The Ruined Project");
    assert.equal(rendered[1].inviterTag,null);assert.equal(rendered[1].invitationSource,"ruined_direct");
    mode="connected";
    assert.equal((await preview.GET(new Request("http://localhost/api/preview/registration-email/image"))).status,404);
    mode="preview";process.env.NODE_ENV="production";
    assert.equal((await preview.GET(new Request("http://localhost/api/preview/registration-email/image"))).status,404);
    assert.equal(rendered.length,2,"blocked routes must not render anything");
  }finally{if(old===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=old;}
});

test("registration recovery endpoint requires its bearer secret and does not accept request recipients",async()=>{
  let calls=0;
  const route=await load("app/api/internal/membership/registration-messages/route.ts",{
    "node:crypto":crypto,"next/server":{NextResponse:{json:(body,options)=>new Response(JSON.stringify(body),options)}},
    "@/lib/membership/registration-message-delivery":{processRegistrationMessageBatch:async(...args)=>{calls++;assert.deepEqual(args,[10]);return{ready:true,enabled:true};}},
  });
  const old=process.env.CRON_SECRET;process.env.CRON_SECRET="private-test-secret";
  try{
    assert.equal((await route.GET(new Request("https://example.test/api/internal/membership/registration-messages"))).status,401);
    assert.equal(calls,0);
    assert.equal((await route.POST(new Request("https://example.test/api/internal/membership/registration-messages?email=attacker@example.test",{headers:{Authorization:"Bearer private-test-secret"}}))).status,200);
    assert.equal(calls,1);
  }finally{if(old===undefined)delete process.env.CRON_SECRET;else process.env.CRON_SECRET=old;}
});


test("welcome preserves a non-expiring accepted member invitation without inventing a 1970 deadline", async t => {
  const f = await fixture(t);
  await f.invite({ expires: null });
  assert.equal((await f.worker.processRegistrationMessageBatch()).sent, 1);
  assert.equal(f.rendered.length, 1);
  assert.equal(f.rendered[0].expiresAt, null);
  assert.equal(f.rendered[0].invitationSource, "member");
  assert.equal(f.rendered[0].recipientName, "Alex from invitation");
  assert.equal(f.rendered[0].inviterName, "Original Inviter");
  assert.doesNotMatch(JSON.stringify(f.rendered[0]), /1970/);
});

test("pre-Foundations uses the approved copy and exact assigned date without a payment receipt or profile drip",()=>{
  const call={startsAt:"2027-03-04T22:00:00.000Z",timeZone:"America/Denver"};
  const message=email.createRegistrationEmail({kind:"pre_foundations",memberName:"Alex",completionBasis:"complimentary",
    siteUrl:new URL("https://members.example.test"),foundationsCall:call});
  assert.equal(message.subject,"A few things worth knowing.");
  assert.doesNotMatch(message.text + message.html, /couple days before each call/);
  for(const copy of ["You’re in. Now what?","FOUNDATIONS STARTS MARCH 4, 2027 AT 3:00 PM MT.",
    "Four calls. 90 minutes each. Time to get to work.","Your calendar: The rest of the year lives in your profile, on the left-hand side.",
    "Open Calendar in your profile and select a call to find its Google Meet link.",
    "Schedule changes: They happen. If they do, you’ll know.","Questions? Check the FAQs on the RU/NED website or reach us at connect@theruinedproject.com.",
    "Your profile is home base.","Everything membership-related lives there.",
    "And before you start digging around wondering if you missed something: if it needs your attention, we’ll tell you.",
    "No scavenger hunts.","No guessing games.","You handle showing up.","We’ll handle keeping you in the loop.","See you in Foundations.","RU/NED"])
    assert.ok(message.text.includes(copy),copy);
  assert.match(message.html,/href="https:\/\/members.example.test\/my"/);
  assert.match(message.html,/color-scheme" content="light only"/);
  assert.match(message.html,/gmail-blend/);
  assert.doesNotMatch(message.text,/November 5|\[|first payment is confirmed|Make yourself recognizable/);
  for(const basis of ["saved_card","complimentary"]) assert.throws(()=>email.createRegistrationEmail({kind:"welcome",memberName:"Alex",
    completionBasis:basis,siteUrl:new URL("https://members.example.test")}),/schedule_unavailable/);
});

test("new welcome success atomically queues exactly one followup a full 24 elapsed hours later",async t=>{
  const f=await fixture(t);
  assert.equal((await f.worker.processRegistrationMessageBatch()).sent,1);
  const welcome=await f.row(),followup=await f.followup();
  assert.equal(followup.source_welcome_id,welcome.id);
  assert.equal(new Date(followup.available_at)-new Date(welcome.sent_at),24*60*60*1000);
  assert.equal(followup.status,"pending");assert.equal(followup.delivery_payload,null);
  assert.equal((await f.worker.processRegistrationMessageBatch()).claimed,0);
  await assert.rejects(f.pg.query("update member_registration_messages set available_at=now() where id=$1",[followup.id]),/full 24 hours/);
  await f.pg.query("update member_registration_messages set status='sent' where id=$1",[welcome.id]);
  assert.equal((await f.pg.query("select count(*)::int as n from member_registration_messages where kind='pre_foundations'")).rows[0].n,1);
  await f.activate();await f.mature();
  assert.equal((await f.worker.processRegistrationMessageBatch()).sent,1);
  assert.equal(f.sends[1].payload.subject,"A few things worth knowing.");
  assert.match(f.sends[1].payload.text,/NOVEMBER 5, 2099/);
  assert.equal(f.providerChecks.length,2);assert.equal(f.providerChecks[0].email,"alex@example.test");
  assert.equal(f.providerSlots.length,1);assert.equal(f.providerSlots[0].checks,2);assert.equal(f.providerSlots[0].sends,1);
  assert.equal(f.providerSlots[0].deadline,f.providerChecks[1].options.deadline);
  assert.equal((await f.worker.processRegistrationMessageBatch()).claimed,0);
});

test("followup pacing budget stops the provider POST while transactional welcome remains unchanged",async t=>{
  const f=await fixture(t);assert.equal((await f.worker.processRegistrationMessageBatch()).sent,1);
  assert.equal(f.providerSlots.length,0);await f.activate();await f.mature();
  f.slotErrors.push(new Error("delivery_budget"));
  assert.equal((await f.worker.processRegistrationMessageBatch()).failed,1);
  assert.equal(f.sends.length,1);assert.equal(f.providerSlots.length,1);
  const followup=await f.followup();assert.equal(followup.status,"failed");assert.equal(followup.last_error,"delivery_budget");
});

test("migration baselines every old welcome out, including an unsent welcome later accepted by provider",async t=>{
  const f=await fixture(t,{beforeMigration:true});
  assert.equal((await f.row()).followup_enabled,false);
  assert.equal((await f.worker.processRegistrationMessageBatch()).sent,1);
  assert.equal(await f.followup(),undefined);
  await assert.rejects(f.pg.query("update member_registration_messages set followup_enabled=true where id=$1",[f.ids.message]),/origin cannot change/);
  await assert.rejects(f.pg.query("insert into member_registration_messages(member_id,kind,source_welcome_id,available_at) values($1,'pre_foundations',$2,now()+interval '2 days')",[f.ids.member,f.ids.message]),/delivered welcome/);
});

test("provider uncertainty never starts the 24-hour clock until welcome acceptance commits",async t=>{
  const f=await fixture(t);f.responses.push(new Error("lost response"));
  assert.equal((await f.worker.processRegistrationMessageBatch()).failed,1);
  assert.equal(await f.followup(),undefined);
  await f.due();assert.equal((await f.worker.processRegistrationMessageBatch()).sent,1);
  assert.deepEqual(f.sends[0],f.sends[1]);
  assert.equal(new Date((await f.followup()).available_at)-new Date((await f.row()).sent_at),86400000);
});

test("followup pause and profile readiness hold never consume an attempt or grant profile access",async t=>{
  const f=await fixture(t);await f.worker.processRegistrationMessageBatch();await f.mature();
  delete process.env.MEMBER_REGISTRATION_EMAILS_ENABLED;
  assert.equal((await f.worker.processRegistrationMessageBatch()).claimed,0);assert.equal(f.sends.length,1);
  process.env.MEMBER_REGISTRATION_EMAILS_ENABLED="true";
  assert.equal((await f.worker.processRegistrationMessageBatch()).deferred,1);
  assert.equal((await f.followup()).last_error,"profile_not_ready");assert.equal((await f.followup()).attempts,0);
  assert.equal((await f.pg.query("select profile_activated_at from member_registration_access")).rows[0].profile_activated_at,null);
  await f.activate();await f.mature();
  assert.equal((await f.worker.processRegistrationMessageBatch()).sent,1);
});

test("followup rechecks current email preference and suppression immediately before sending",async t=>{
  for(const change of [async f=>f.consent("withdrawn"),async f=>f.pg.query("insert into communication_contacts(email_normalized,delivery_state) values('alex@example.test','suppressed')")]) {
    const f=await fixture(t);await f.worker.processRegistrationMessageBatch();await f.activate();await f.mature();
    f.hooks.push(()=>change(f));
    assert.equal((await f.worker.processRegistrationMessageBatch()).manualReview,1);
    assert.equal(f.sends.length,1,"only the transactional welcome reached the provider");
    assert.equal((await f.followup()).last_error,"membership_email_unavailable");
  }
});

test("followup never sends without consent, to an unverified identity, or after Foundations starts",async t=>{
  for(const change of [async f=>f.pg.query("delete from member_consents"),async f=>f.pg.query("update member_lifecycle set standing_state='paused'"),async f=>f.consent("accepted","old@example.test"),
    async f=>f.pg.query("update person_email_addresses set verification_state='unverified'"),async f=>{
      await f.pg.query("update member_registration_access set registered_at=now()-interval '1 year'");
      await f.pg.query("update experiences set starts_at=now()-interval '1 hour',ends_at=now()+interval '30 minutes'");
    }]) {
    const f=await fixture(t);await f.worker.processRegistrationMessageBatch();await f.activate();await f.mature();await change(f);
    assert.equal((await f.worker.processRegistrationMessageBatch()).cancelled,1);assert.equal(f.sends.length,1);
  }
});

test("nonpaid welcome waits for its unambiguous explicit Foundations invitation, never guesses a cohort",async t=>{
  const f=await fixture(t,{basis:"complimentary"});
  await f.pg.query("update experience_registrations set source='member'");
  assert.equal((await f.worker.processRegistrationMessageBatch()).deferred,1);
  assert.equal((await f.row()).last_error,"foundations_schedule_unavailable");assert.equal(f.sends.length,0);
  await f.pg.query("update experience_registrations set source='ops'");
  const other=crypto.randomUUID();await f.pg.query("insert into experiences select $1,starts_at+interval '1 month',ends_at+interval '1 month',timezone,visibility,registration_mode,status,cancelled_at from experiences",[other]);
  await f.pg.query("insert into private.member_email_cadence_event_bindings(experience_id,kind) values($1,'foundations_01')",[other]);
  await f.pg.query("insert into experience_registrations(experience_id,member_id,status,source) values($1,$2,'registered','ops')",[other,f.ids.member]);
  await f.due();assert.equal((await f.worker.processRegistrationMessageBatch()).deferred,1);assert.equal(f.sends.length,0);
  await f.pg.query("update experience_registrations set status='cancelled' where experience_id=$1",[other]);
  await f.due();assert.equal((await f.worker.processRegistrationMessageBatch()).sent,1);
  assert.match(f.sends[0].payload.text,/November 5, 2099/);assert.doesNotMatch(f.sends[0].payload.text,/November 5, 2026/);
});

test("complimentary welcome follows its effective assigned group, never a retained invitation from another group",async t=>{
  const f=await fixture(t,{basis:"complimentary"});
  const assigned=schedules.foundationsBillingScheduleForMonth("2099-12","monthly");
  await f.pg.exec(`create table private.member_complimentary_foundations_cohorts(member_id uuid primary key,schedule jsonb);
    create function private.ruined_assign_complimentary_foundations(uuid) returns jsonb language sql as
      'select schedule from private.member_complimentary_foundations_cohorts where member_id=$1';`);
  await f.pg.query("insert into private.member_complimentary_foundations_cohorts values($1,$2)",[f.ids.member,JSON.stringify(assigned)]);
  await f.pg.query("update private.member_email_cadence_event_bindings set cohort_month='2099-11'");
  assert.equal((await f.worker.processRegistrationMessageBatch()).deferred,1,"an assigned month alone cannot invent a calendar invitation");
  const other=crypto.randomUUID();
  await f.pg.query("insert into experiences select $1,$2::timestamptz,$2::timestamptz+interval '90 minutes',timezone,visibility,registration_mode,status,cancelled_at from experiences",[other,assigned.callStartsAt[0]]);
  await f.pg.query("insert into private.member_email_cadence_event_bindings values($1,'foundations_01','members','2099-12')",[other]);
  await f.pg.query("insert into experience_registrations(experience_id,member_id,status,source) values($1,$2,'registered','ops')",[other,f.ids.member]);
  await f.due();assert.equal((await f.worker.processRegistrationMessageBatch()).sent,1);
  assert.match(f.sends[0].payload.text,/December/);assert.doesNotMatch(f.sends[0].payload.text,/November 5, 2099/);
});

test("frozen followup retries identical bytes/key but stops on changed cohort or provider suppression",async t=>{
  const f=await fixture(t);await f.worker.processRegistrationMessageBatch();await f.activate();await f.mature();
  f.responses.push(new Error("lost response"));assert.equal((await f.worker.processRegistrationMessageBatch()).failed,1);
  await f.mature();assert.equal((await f.worker.processRegistrationMessageBatch()).sent,1);
  assert.deepEqual(f.sends[1],f.sends[2]);
  const g=await fixture(t);await g.worker.processRegistrationMessageBatch();await g.activate();await g.mature();
  g.hooks.push(()=>g.pg.query("update experiences set starts_at=starts_at+interval '1 hour',ends_at=ends_at+interval '1 hour'"));
  assert.equal((await g.worker.processRegistrationMessageBatch()).manualReview,1);assert.equal(g.sends.length,1);
  assert.equal((await g.followup()).last_error,"foundations_schedule_changed_requires_review");
  const h=await fixture(t);await h.worker.processRegistrationMessageBatch();await h.activate();await h.mature();
  h.providerErrors.push(new Error("recipient_suppressed"));
  assert.equal((await h.worker.processRegistrationMessageBatch()).manualReview,1);assert.equal(h.sends.length,1);
});

test("registration editable defaults reproduce authored output and validate only supported plain-text fields",()=>{
  for(const kind of ["welcome","pre_foundations","profile_ready"]) {
    const defaults=email.getRegistrationEditableTemplate(kind);
    const input={kind,foundationsCall,memberName:"Alex",completionBasis:"complimentary",siteUrl:new URL("https://members.example.test")};
    assert.deepEqual(email.createRegistrationEmail(input),email.createRegistrationEmail({...input,templateOverride:{subject:defaults.subject,body:defaults.body}}));
    assert.ok(defaults.tokens.includes("{{member_name}}"));
    const subjectOnly=email.createRegistrationEmail({...input,templateOverride:{subject:"Edited subject",body:defaults.body}});
    if(kind==="welcome"){assert.match(subjectOnly.html,/first-thank-you-cadehandy2\.png/);assert.match(subjectOnly.html,/after-the-fear-cadehandy2\.png/);}
    if(kind!=="profile_ready")assert.equal(subjectOnly.text,email.createRegistrationEmail(input).text);
    assert.throws(()=>email.validateRegistrationTemplateOverride(kind,{subject:"New\nBcc: other@example.test",body:"Body"}),/subject/);
    for(const token of ["{{secret}}","{{{member_name}}}","{{member_name", "{{}}"])
      assert.throws(()=>email.validateRegistrationTemplateOverride(kind,{subject:"New",body:token}),/field/);
  }
});

test("registration edits escape content while immutable payment facts, terms and functional profile links survive",()=>{
  const message=email.createRegistrationEmail({kind:"welcome",memberName:'Alex <script>',completionBasis:"paid_membership",
    paidMembership:confirmedPaidMembership,siteUrl:new URL("https://members.example.test"),
    templateOverride:{subject:"Welcome {{member_name}}",body:"{{member_name}}, hello.\n\nYour call: {{first_call}}.\n\n<script>alert(1)</script>"}});
  assert.match(message.text,/Alex <script>, hello/);assert.match(message.html,/&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(message.html,/<script>/);assert.match(message.text,/\$375\.18 USD paid/);
  assert.match(message.text,/11 further monthly installments/);assert.match(message.text,/Your accepted agreement:/);
  assert.match(message.text,/November 5, 2026 at 3:00 PM MT/);
  assert.match(message.html,/color-scheme" content="light only"/);assert.match(message.html,/gmail-blend/);
  const profile=email.createRegistrationEmail({kind:"profile_ready",memberName:"Alex",completionBasis:"saved_card",siteUrl:new URL("https://members.example.test"),
    templateOverride:{subject:'A new <heading>',body:"Hello {{member_name}}.\n\nA different profile note."}});
  assert.match(profile.html,/A new &lt;heading&gt;/);assert.match(profile.text,/does not authorize future charges/);
  assert.match(profile.html,/href="https:\/\/members.example.test\/my"/);
  assert.match(profile.text,/A different profile note/);
  assert.match(profile.text,/Add your photo/,"the screenshot guide survives intro edits");
});

test("new registration payload uses current approved override once; uncertain retries never adopt a later edit",async t=>{
  const f=await fixture(t);
  await f.pg.exec("create table private.member_communication_template_overrides(key text primary key,subject text,body text)");
  await f.pg.query("insert into private.member_communication_template_overrides values('registration:welcome',$1,$2)",[
    "A personal welcome for {{member_name}}","Hello {{member_name}}.\n\nYour first call: {{first_call}}."]);
  f.responses.push(new Error("uncertain response"));
  assert.equal((await f.worker.processRegistrationMessageBatch()).failed,1);
  assert.equal(f.sends[0].payload.subject,"A personal welcome for Alex Rivera");assert.match(f.sends[0].payload.text,/November 5, 2099/);
  await f.pg.query("update private.member_communication_template_overrides set subject='Changed later',body='Do not replace frozen bytes.'");
  await f.due();assert.equal((await f.worker.processRegistrationMessageBatch()).sent,1);
  assert.deepEqual(f.sends[0],f.sends[1]);
});
