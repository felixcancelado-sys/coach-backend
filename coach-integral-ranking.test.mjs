import test from 'node:test';
import assert from 'node:assert/strict';
import { annualBookPlan,weekBoundary } from './coach-goals-calendar.mjs';
import { latestClosedCoachWeek,coachRankingFromRows,readCoachClosedRanking } from './coach-integral-ranking.mjs';
const year=2027, week=annualBookPlan(year)[0], end=weekBoundary(week.endExclusive);
test('closed weeks only',()=>{assert.equal(latestClosedCoachWeek(year,new Date(end-1)),null);assert.deepEqual(latestClosedCoachWeek(year,end),week);});
test('caps daily practices, excludes staff, weekends, outside week and unknown students',()=>{
 const rows=[{account_id:'a',day:week.start,category:'phrases',count:40},{account_id:'a',day:week.start,category:'instructions',count:10},{account_id:'a',day:'2027-02-06',category:'places',count:20},{account_id:'a',day:week.endExclusive,category:'phrases',count:3},{account_id:'foreign',day:week.start,category:'phrases',count:3}];
 const data=coachRankingFromRows(week,year,['a','b','c'],new Set(['a','b','foreign']),rows);
 assert.equal(data.target,15);assert.deepEqual(data.scores,[{studentId:'a',credited:3},{studentId:'b',credited:0}]);
});
test('holiday is excluded',()=>{
 const holidayWeek=annualBookPlan(year).find(w=>w.start==='2027-03-22'); assert.ok(holidayWeek===undefined || coachRankingFromRows(holidayWeek,year,[],new Set(),[]).target<15);
 const may=annualBookPlan(year).find(w=>w.start==='2027-05-10'); if(may){const d=coachRankingFromRows(may,year,['a'],new Set(['a']),[{account_id:'a',day:may.start,category:'phrases',count:3}]); assert.equal(d.target,12);assert.equal(d.scores[0].credited,0);}
});
test('read scoped to supplied ids and year; no queries before season',async()=>{
 const calls=[];const pool={query:async(sql,args)=>{calls.push({sql,args});return {rows:sql.includes('coach_card_practices')?[{account_id:'a',day:week.start,category:'phrases',count:3}]:[]};}};
 assert.equal(await readCoachClosedRanking(pool,year,new Date(end-1),['a']),null);assert.equal(calls.length,0);
 const data=await readCoachClosedRanking(pool,year,end,['a']);assert.equal(data.scores[0].credited,3);assert.deepEqual(calls[0].args.slice(0,2),[year,['a']]);assert.match(calls[0].sql,/account_kind='student'/);
});
