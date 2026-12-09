import test from "node:test";
import assert from "node:assert/strict";
import { annualBookPlan, currentBookWeek, weekBoundary } from "../coach-goals-calendar.mjs";
import { calculateCoachGoal, calculateCoachStreak } from "../coach-participation-goals.mjs";
import { latestClosedCoachWeek } from "../coach-integral-ranking.mjs";
test("146 annual calendars: all 80 slots, chronological, 2-3 activities",()=>{
 for(let y=2027;y<=2099;y++)for(const m of [2,3]){
  const p=annualBookPlan(y,m);assert.equal(p.length,m===2?32:28);
  assert.ok(p[0].start>=`${y}-0${m}-01`);assert.equal(new Date(p[0].start+"T00:00:00Z").getUTCDay(),1);
  const slots=p.flatMap(w=>w.slots.map(s=>`${s.unitOrder}:${s.activityOrder}`));assert.equal(slots.length,80);assert.equal(new Set(slots).size,80);
  assert.ok(p.every((w,i)=>w.slots.length>=2&&w.slots.length<=3&&(!i||p[i-1].endExclusive<=w.start)));
  assert.ok(p.at(-1).start<`${y}-11-01`);
 }
});
test("March starts with first activity, February unassessed",()=>{
 const p=annualBookPlan(2027,3);assert.equal(p[0].start,"2027-03-01");assert.deepEqual(p[0].slots[0],{unitOrder:1,activityOrder:1});
 assert.equal(currentBookWeek(p,new Date("2027-02-26T17:00:00Z")),null);
 const identity={kind:"student",role:"student",year:2027,startMonth:3,id:"test"};
 const before=calculateCoachGoal(identity,new Date("2027-02-26T17:00:00Z"));assert.equal(before.status,"NOT_STARTED");assert.equal(before.startMonth,3);
 assert.equal(calculateCoachStreak(identity,new Date("2027-02-26T17:00:00Z")).current,0);
 assert.equal(latestClosedCoachWeek(2027,new Date("2027-03-01T05:00:00Z"),3),null);
 const first=calculateCoachGoal(identity,new Date("2027-03-01T17:00:00Z"));assert.equal(first.daily.target,3);assert.equal(first.week.start,"2027-03-01");
});

// The installer provides the compiled Book calendar for cross-service parity.
test("Book and Coach calendars are identical",{skip:!process.env.TIZAPP_CALENDAR_BOOK_DIST},async()=>{
 const {createRequire}=await import("node:module");const book=createRequire(import.meta.url)(process.env.TIZAPP_CALENDAR_BOOK_DIST);
 for(let y=2027;y<=2099;y++)for(const m of [2,3])assert.deepEqual(book.annualBookPlan(y,m),annualBookPlan(y,m));
});
