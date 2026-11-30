import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {practiceFixture,ids} from './helpers/practice-fixture.mjs';

const migration=await readFile(new URL('../db/migrations/20261130233000_manual_foundations_badges.sql',import.meta.url),'utf8');
async function setup(t){
 const f=await practiceFixture(t);
 await f.db.exec("create or replace function private.ruined_member_profile_released(target_member_id uuid) returns boolean language sql as 'select true'");
 await f.db.exec(migration);
 const grant=(member=ids.member,key='foundations-2',actor=ids.auth)=>f.db.query("insert into private.member_foundations_badge_grants(member_id,badge_key,awarded_by_auth_user_id,reason) values($1,$2,$3,'Explicit operator award') on conflict(member_id,badge_key) do nothing",[member,key,actor]);
 const progress=async()=> (await f.db.query('select * from private.ruined_member_badge_progress($1) order by badge_key',[ids.member])).rows;
 return {...f,grant,progress};
}

test('manual F2/F3 evidence preserves all earned-work rules and creates no work or awards on installation',async t=>{
 const f=await setup(t);
 const before=await f.progress();
 assert.deepEqual(before.filter(p=>['foundations-2','foundations-3'].includes(p.badge_key)).map(p=>[p.badge_key,p.progress,p.target,p.earned_at]),[['foundations-2',0,1,null],['foundations-3',0,1,null]]);
 assert.equal((await f.db.query('select * from member_badge_awards')).rows.length,0);
 await assert.rejects(f.grant(),/administrator/);
 await f.db.query("insert into platform_role_grants(auth_user_id,role_slug) values($1,'ops_admin')",[ids.auth]);
 await f.grant();await f.grant();await f.grant(ids.member,'foundations-3');
 const after=await f.progress();
 assert.deepEqual(after.filter(p=>!['foundations-2','foundations-3'].includes(p.badge_key)),before.filter(p=>!['foundations-2','foundations-3'].includes(p.badge_key)));
 for(const key of ['foundations-2','foundations-3']){const p=after.find(p=>p.badge_key===key);assert.equal(p.progress,1);assert.equal(p.target,1);assert.ok(p.earned_at);assert.equal(p.source_event_id,`manual-foundations:${ids.member}:${key}`);}
 assert.equal((await f.db.query('select * from private.member_foundations_badge_grants')).rows.length,2);
 assert.equal((await f.db.query('select * from member_practice_work')).rows.length,0);
 assert.equal((await f.db.query('select * from member_foundation_requirement_completions')).rows.length,0);
 assert.equal((await f.db.query('select * from member_badge_awards')).rows.length,0);
 await f.db.query("insert into member_badge_awards(member_id,badge_key,earned_at,source_event_id,rule_version,public_visible) select $1,badge_key,earned_at,source_event_id,1,true from private.ruined_member_badge_progress($1) where badge_key in ('foundations-2','foundations-3') and progress>=target and earned_at<=statement_timestamp() on conflict(member_id,badge_key) do nothing",[ids.member]);
 const snap=await f.get();assert.equal(snap.badges.f2.earned,true);assert.equal(snap.badges.f3.earned,true);assert.equal(snap.badges.f4.earned,false);
});

test('manual grants reject invalid actors, badge keys, future dates and inactive owners; erasure removes evidence',async t=>{
 const f=await setup(t);
 await f.db.query("insert into platform_role_grants(auth_user_id,role_slug) values($1,'ops_admin')",[ids.auth]);
 await assert.rejects(f.grant(ids.member,'foundations-4'));
 await assert.rejects(f.db.query("insert into private.member_foundations_badge_grants(member_id,badge_key,awarded_by_auth_user_id,awarded_at,reason) values($1,'foundations-2',$2,statement_timestamp()+interval '1 day','Test')",[ids.member,ids.auth]),/future/);
 await f.db.query("update member_lifecycle set account_state='suspended' where member_id=$1",[ids.otherMember]);
 await assert.rejects(f.grant(ids.otherMember),/active released/);
 await f.grant();
 await assert.rejects(f.db.query("update private.member_foundations_badge_grants set reason='Changed' where member_id=$1",[ids.member]),/immutable/);
 await f.db.query("update platform_role_grants set revoked_at=statement_timestamp() where auth_user_id=$1 and role_slug='ops_admin'",[ids.auth]);
 await assert.rejects(f.grant(ids.member,'foundations-3'),/administrator/);
 await f.db.query('update ruined_members set deleted_at=statement_timestamp() where id=$1',[ids.member]);
 assert.equal((await f.db.query('select * from private.member_foundations_badge_grants')).rows.length,0);
 assert.equal((await f.progress()).filter(p=>['foundations-2','foundations-3'].includes(p.badge_key)).length,0);
 assert.equal((await f.db.query("select has_table_privilege('anon','private.member_foundations_badge_grants','INSERT') as anon,has_table_privilege('authenticated','private.member_foundations_badge_grants','INSERT') as authenticated")).rows[0].anon,false);
 assert.equal((await f.db.query("select has_function_privilege('authenticated','private.ruined_member_badge_progress(uuid)','EXECUTE') as allowed")).rows[0].allowed,false);
});
