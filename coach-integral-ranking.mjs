import { annualBookPlan, weekBoundary } from './coach-goals-calendar.mjs';
import { calculateCoachGoal } from './coach-participation-goals.mjs';

export function latestClosedCoachWeek(year, now, startMonth = 2) {
  return annualBookPlan(year,startMonth).filter(w=>weekBoundary(w.endExclusive)<=now).at(-1) ?? null;
}
export function coachRankingFromRows(week, year, ids, knownIds, rows, startMonth = 2) {
  const cutoff=new Date(weekBoundary(week.endExclusive).getTime()-1);
  const byId=new Map();
  for(const row of rows){
    if(row.day<week.start||row.day>=week.endExclusive) continue;
    const list=byId.get(row.account_id)??[]; list.push(row); byId.set(row.account_id,list);
  }
  const identity={kind:'student',role:'student',year,startMonth};
  const baseline=calculateCoachGoal(identity,cutoff,[]);
  const target=baseline.weekly?.target??0;
  if(!target) return null;
  const scores=[];
  for(const studentId of new Set(ids)){
    if(!knownIds.has(studentId)) continue;
    const goal=calculateCoachGoal({...identity,id:studentId},cutoff,byId.get(studentId)??[]);
    if(goal.weekly?.target!==target) throw Error('Ranking calendar mismatch');
    scores.push({studentId,credited:goal.weekly.credited});
  }
  return {start:week.start,endExclusive:week.endExclusive,target,scores};
}
export async function readCoachClosedRanking(pool, year, now, ids, startMonth = 2) {
  const week=latestClosedCoachWeek(year,now,startMonth);
  if(!week) return null;
  if(!ids.length) return coachRankingFromRows(week,year,ids,new Set(),[],startMonth);
  const from=weekBoundary(week.start),until=weekBoundary(week.endExclusive);
  const result=await pool.query(`SELECT account_id, to_char(practiced_at AT TIME ZONE 'America/Bogota','YYYY-MM-DD') AS day, category, COUNT(*)::int AS count
    FROM coach_card_practices_2027
    WHERE account_kind='student' AND academic_year=$1 AND account_id=ANY($2::text[]) AND practiced_at >= $3 AND practiced_at < $4
      AND category IN ('phrases','places','vocabulary') GROUP BY 1,2,3`,[year,ids,from,until]);
  const accesses=await pool.query(`SELECT DISTINCT tizapp_student_id FROM coach_sso_accesses
    WHERE tizapp_student_id=ANY($1::text[]) AND accessed_at >= $2 AND accessed_at < $3`,[ids,weekBoundary(annualBookPlan(year,startMonth)[0].start),until]);
  const known=new Set([...accesses.rows.map(r=>r.tizapp_student_id),...result.rows.map(r=>r.account_id)]);
  return coachRankingFromRows(week,year,ids,known,result.rows,startMonth);
}
