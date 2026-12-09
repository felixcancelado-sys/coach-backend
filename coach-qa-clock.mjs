const QA_DATES = {"tizapp-qa27-institution-before": "2026-12-09T22:00:00.000Z", "tizapp-qa27-institution-first": "2027-02-05T22:00:00.000Z", "tizapp-qa27-institution-full": "2027-02-26T22:00:00.000Z"};
const QA_STUDENTS = {"tizapp-qa27-student-before-a": "tizapp-qa27-institution-before", "tizapp-qa27-student-first-a": "tizapp-qa27-institution-first", "tizapp-qa27-student-full-a": "tizapp-qa27-institution-full", "tizapp-qa27-student-full-b": "tizapp-qa27-institution-full", "tizapp-qa27-student-full-c": "tizapp-qa27-institution-full", "tizapp-qa27-student-full-d": "tizapp-qa27-institution-full", "tizapp-qa27-student-full-e": "tizapp-qa27-institution-full"};
const QA_TEACHERS = {"tizapp-qa27-teacher-before-a": "tizapp-qa27-institution-before", "tizapp-qa27-teacher-first-a": "tizapp-qa27-institution-first", "tizapp-qa27-teacher-full-a": "tizapp-qa27-institution-full", "tizapp-qa27-teacher-full-b": "tizapp-qa27-institution-full"};
export function qaClassroomDate(institutionId, ids) {
  if (typeof institutionId !== 'string' || !Object.hasOwn(QA_DATES,institutionId) || !Array.isArray(ids) || !ids.length || !ids.every(id=>typeof id==='string' && Object.hasOwn(QA_STUDENTS,id) && QA_STUDENTS[id]===institutionId)) return null;
  return new Date(QA_DATES[institutionId]);
}
export function qaSubjectDate(identity) {
  if (!identity || identity.year!==2027) return null;
  const map=identity.kind==='student'&&identity.role==='student'?QA_STUDENTS:identity.kind==='staff'&&identity.role==='teacher'?QA_TEACHERS:null;
  if (!map || typeof identity.id!=='string' || !Object.hasOwn(map,identity.id)) return null;
  return new Date(QA_DATES[map[identity.id]]);
}
