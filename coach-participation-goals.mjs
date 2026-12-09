import { qaSubjectDate } from "./coach-qa-clock.mjs";
import { annualBookPlan, currentBookWeek, weekBoundary } from './coach-goals-calendar.mjs';
const DAY = 86400000;
const iso = ms => new Date(ms).toISOString().slice(0,10);
const civil = (y,m,d) => Date.UTC(y,m-1,d);
const plus = (day,n) => iso(Date.parse(day+'T00:00:00Z')+n*DAY);
const nextMonday = ms => ms + ((8-new Date(ms).getUTCDay())%7)*DAY;
function easter(y) {
  const a=y%19,b=Math.floor(y/100),c=y%100,d=Math.floor(b/4),e=b%4,f=Math.floor((b+8)/25),g=Math.floor((b-f+1)/3),h=(19*a+b-d-g+15)%30,i=Math.floor(c/4),k=c%4,l=(32+2*e+2*i-h-k)%7,m=Math.floor((a+11*h+22*l)/451),n=h+l-7*m+114;
  return civil(y,Math.floor(n/31),n%31+1);
}
export function holidays(year) {
  const fixed=[[1,1],[5,1],[7,20],[8,7],[12,8],[12,25]].map(([m,d])=>civil(year,m,d));
  const moved=[[1,6],[3,19],[6,29],[7,9],[8,15],[10,12],[11,1],[11,11]].map(([m,d])=>nextMonday(civil(year,m,d)));
  const p=easter(year);
  return new Set([...fixed,...moved,...[-3,-2,43,64,71].map(n=>p+n*DAY)].map(iso));
}
const categories = ['everyday','curricular','pedagogical'];
const group = {phrases:'everyday',places:'everyday',vocabulary:'curricular',instructions:'pedagogical',verbs:'pedagogical'};
const studentCategories = ['phrases','places','vocabulary'];
const percent=(n,d)=>d?Math.round(n/d*100):null;
const dayAt = now => iso(now.getTime()-5*3600000);
export function goalContext(identity,now) {
  const today=dayAt(now);
  if (!identity || !Number.isInteger(identity.year) || identity.year<2027 || identity.year>2099 || !(identity.kind==='student'&&identity.role==='student'||identity.kind==='staff'&&identity.role==='teacher')) return {today,status:'NOT_CONFIGURED',week:null};
  const plan=annualBookPlan(identity.year,identity.startMonth ?? 2);
  const week=currentBookWeek(plan,now);
  return {today,status:week?'ACTIVE':now<weekBoundary(plan[0].start)?'NOT_STARTED':'NO_GOAL',week};
}
export function calculateCoachGoal(identity,now,rows=[]) {
  const ctx=goalContext(identity,now);
  const base={ok:true,academicYear:identity.year,timezone:'America/Bogota',role:identity.role,today:ctx.today,startMonth:identity.startMonth ?? 2};
  if (!ctx.week) return {...base,status:ctx.status,week:null,daily:null,weekly:null,days:[]};
  const {week,today}=ctx;
  const staff=identity.kind==='staff';
  const off=holidays(identity.year);
  const days=Array.from({length:7},(_,i)=>{
    const date=plus(week.start,i),required=i<5&&!off.has(date),future=date>today;
    const counts=Object.fromEntries(categories.map(c=>[c,0]));
    let actual=0;
    for(const r of rows) {
      if(r.day!==date||future) continue;
      const n=Number(r.count);
      if(!Number.isSafeInteger(n)||n<0) throw Error('Invalid practice count');
      if(staff&&Object.hasOwn(group,r.category)) { counts[group[r.category]]+=n; actual+=n; }
      else if(!staff&&studentCategories.includes(r.category)) actual+=n;
    }
    const credited=required&&!future?(staff?categories.filter(c=>counts[c]>0).length:Math.min(actual,3)):0;
    const target=required?3:0;
    const status=!required?'NO_GOAL':future?'UPCOMING':credited===3?'MET':date<today?'MISSED':'IN_PROGRESS';
    return {date,required,target,actual,credited,percent:required&&!future?percent(credited,3):null,status,...(staff?{categories:counts}:{})};
  });
  const target=days.reduce((a,d)=>a+d.target,0),credited=days.reduce((a,d)=>a+d.credited,0),actual=days.reduce((a,d)=>a+d.actual,0);
  const toDateTarget=days.filter(d=>d.date<=today).reduce((a,d)=>a+d.target,0);
  return {...base,status:target===0?'NO_GOAL':credited===target?'MET':'IN_PROGRESS',week:{period:week.period,number:week.week,start:week.start,endExclusive:week.endExclusive},daily:days.find(d=>d.date===today),weekly:{target,credited,actual,percent:percent(credited,target),toDateTarget,toDatePercent:percent(credited,toDateTarget)},days};
}
export function calculateCoachStreak(identity,now,rows=[]) {
  let current=0,best=0;
  const ctx=goalContext(identity,now);
  if(ctx.status==='NOT_CONFIGURED') return null;
  for(const week of annualBookPlan(identity.year,identity.startMonth ?? 2)) {
    if(weekBoundary(week.start)>now) break;
    const asOf=new Date(Math.min(now.getTime(),weekBoundary(week.endExclusive).getTime()-1));
    const goal=calculateCoachGoal(identity,asOf,rows.filter(r=>r.day>=week.start&&r.day<week.endExclusive));
    for(const day of goal.days) {
      if(day.status==='MET') { current++; best=Math.max(best,current); }
      else if(day.status==='MISSED') current=0;
    }
  }
  return {current,best,unit:'day',scope:'academic_year',provisional:true};
}
export async function readCoachGoals(pool,identity,now=qaSubjectDate(identity)??new Date()) {
  const ctx=goalContext(identity,now);
  if(ctx.status==='NOT_CONFIGURED') return {...calculateCoachGoal(identity,now),streak:null};
  if(ctx.status==='NOT_STARTED') return {...calculateCoachGoal(identity,now),streak:calculateCoachStreak(identity,now)};
  if(!pool) throw Error('Storage unavailable');
  const plan=annualBookPlan(identity.year,identity.startMonth ?? 2);
  const result=await pool.query(`SELECT to_char(practiced_at AT TIME ZONE 'America/Bogota','YYYY-MM-DD') AS day, category, COUNT(*)::int AS count
    FROM coach_card_practices_2027
    WHERE account_kind=$1 AND account_id=$2 AND academic_year=$3 AND practiced_at >= $4 AND practiced_at < $5 AND practiced_at <= $6
    GROUP BY 1,2`,[identity.kind,identity.id,identity.year,weekBoundary(plan[0].start),weekBoundary(plan[plan.length-1].endExclusive),now]);
  return {...calculateCoachGoal(identity,now,result.rows),streak:calculateCoachStreak(identity,now,result.rows)};
}
