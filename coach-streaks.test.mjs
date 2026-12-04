import test from 'node:test';
import assert from 'node:assert/strict';
import {calculateCoachStreak,readCoachGoals} from './coach-participation-goals.mjs';
const s={kind:'student',role:'student',id:'s',year:2027},t={kind:'staff',role:'teacher',id:'t',year:2027};
const at=d=>new Date(d+'T12:00:00-05:00');
const row=(day,category,count)=>({day,category,count});
test('streak across weekend, unfinished day, miss, and annual best',()=>{
 const rows=['2027-02-01','2027-02-02','2027-02-03','2027-02-04','2027-02-05'].map(d=>row(d,'phrases',5));
 assert.equal(calculateCoachStreak(s,at('2027-02-08'),rows).current,5);
 assert.equal(calculateCoachStreak(s,at('2027-02-09'),rows).current,0);
 assert.equal(calculateCoachStreak(s,at('2027-02-09'),rows).best,5);
 assert.equal(calculateCoachStreak(s,at('2027-02-08'),[...rows,row('2027-02-08','places',3)]).current,6);
});
test('teacher requires every category, PV excluded',()=>{
 const rows=[row('2027-02-01','phrases',1),row('2027-02-01','vocabulary',1),row('2027-02-01','pv',4)];
 assert.equal(calculateCoachStreak(t,at('2027-02-01'),rows).current,0);
 assert.equal(calculateCoachStreak(t,at('2027-02-01'),[...rows,row('2027-02-01','verbs',1)]).current,1);
});
test('recess and holiday preserve streak, preterm zero, nonteacher excluded',()=>{
 const rows=['2027-03-15','2027-03-16','2027-03-17','2027-03-18','2027-03-19'].map(d=>row(d,'phrases',3));
 assert.equal(calculateCoachStreak(s,at('2027-03-24'),rows).current,5);
 assert.equal(calculateCoachStreak(s,at('2027-07-12'),[row('2027-07-09','phrases',3)]).current,1); // Friday to Monday holiday
 assert.equal(calculateCoachStreak(s,at('2027-01-01'),rows).current,0);
 assert.equal(calculateCoachStreak({...t,role:'manager'},at('2027-02-01'),rows),null);
});
test('annual query scoped to account and year, no silent DB fallback',async()=>{
 const pool={query:async(sql,args)=>{assert.match(sql,/account_kind=\$1 AND account_id=\$2 AND academic_year=\$3/);assert.deepEqual(args.slice(0,3),['student','s',2027]);return {rows:[row('2027-02-01','phrases',3)]};}};
 assert.equal((await readCoachGoals(pool,s,at('2027-02-02'))).streak.current,1);
 await assert.rejects(readCoachGoals(null,s,at('2027-03-24')));
});
