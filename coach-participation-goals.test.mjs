import test from 'node:test';
import assert from 'node:assert/strict';
import {calculateCoachGoal,readCoachGoals,holidays} from './coach-participation-goals.mjs';
import {annualBookPlan} from './coach-goals-calendar.mjs';
const s={kind:'student',role:'student',year:2027,id:'s1'}, t={kind:'staff',role:'teacher',year:2027,id:'t1'};
const at=d=>new Date(d+'T12:00:00-05:00');
const row=(day,category,count)=>({day,category,count});
test('weekly caps and no compensation, weekend optional',()=>{
 const r=calculateCoachGoal(s,at('2027-02-07'),[row('2027-02-01','phrases',5),row('2027-02-02','places',3),row('2027-02-03','vocabulary',2),row('2027-02-05','phrases',3),row('2027-02-06','phrases',4),row('2027-02-05','pv',10)]);
 assert.equal(r.weekly.target,15);assert.equal(r.weekly.credited,11);assert.equal(r.weekly.actual,17);assert.equal(r.weekly.percent,73);assert.equal(r.daily.status,'NO_GOAL');assert.equal(r.days[3].status,'MISSED');
});
test('teachers one per category, PV not a substitute',()=>{
 const r=calculateCoachGoal(t,at('2027-02-01'),[row('2027-02-01','phrases',2),row('2027-02-01','places',2),row('2027-02-01','vocabulary',1),row('2027-02-01','pv',3),row('2027-02-02','verbs',1)]);
 assert.equal(r.daily.credited,2);assert.equal(r.daily.actual,5);assert.equal(r.daily.categories.pedagogical,0);assert.equal(r.days[1].status,'UPCOMING');assert.equal(r.weekly.toDateTarget,3);
 const met=calculateCoachGoal(t,at('2027-02-01'),[row('2027-02-01','places',1),row('2027-02-01','vocabulary',1),row('2027-02-01','instructions',1)]);assert.equal(met.daily.status,'MET');
});
test('calendar, holidays and no-goal boundaries',()=>{
 for(let y=2027;y<=2099;y++){assert.equal(annualBookPlan(y).length,32);assert.equal(holidays(y).size>=17,true);}
 for(const d of ['2027-03-24','2027-06-24','2027-07-02','2027-10-13','2027-11-05'])assert.equal(calculateCoachGoal(s,at(d)).status,'NO_GOAL');
 assert.equal(calculateCoachGoal(s,new Date('2027-02-01T04:59:59Z')).status,'NOT_STARTED');
 assert.equal(calculateCoachGoal(s,new Date('2027-02-01T05:00:00Z')).daily.date,'2027-02-01');
 assert.ok(holidays(2027).has('2027-07-12'));assert.ok(holidays(2027).has('2027-07-20'));
 const r=calculateCoachGoal(s,at('2027-07-12'));assert.equal(r.daily.status,'NO_GOAL');assert.equal(r.weekly.target,12);
 assert.equal(calculateCoachGoal({...t,role:'manager'},at('2027-02-01')).status,'NOT_CONFIGURED');
});
test('scoped SQL and unavailable storage',async()=>{
 const now=at('2027-02-01');const pool={query:async(sql,args)=>{assert.match(sql,/account_kind=\$1 AND account_id=\$2 AND academic_year=\$3/);assert.deepEqual(args.slice(0,3),['student','s1',2027]);assert.equal(args[3].toISOString(),'2027-02-01T05:00:00.000Z');return{rows:[row('2027-02-01','phrases',3)]};}};
 assert.equal((await readCoachGoals(pool,s,now)).daily.status,'MET');await assert.rejects(readCoachGoals(null,s,now));
 assert.equal((await readCoachGoals(null,s,at('2027-01-01'))).status,'NOT_STARTED');
});
