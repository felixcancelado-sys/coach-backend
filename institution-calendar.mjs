export async function readInstitutionStartMonth(coreUrl, role, subjectId, academicYear) {
  const secret = process.env.TIZAPP_PARTICIPATION_READ_SECRET;
  if (!secret || !/^[a-f0-9]{64}$/.test(secret)) throw new Error("Calendar service not configured");
  const url = new URL(coreUrl);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/") throw new Error("Invalid calendar service URL");
  const response = await fetch(new URL("/auth/internal/institution-calendar/resolve",url),{method:"POST",redirect:"error",signal:AbortSignal.timeout(8000),headers:{Authorization:`Bearer ${secret}`,"Content-Type":"application/json","Cache-Control":"no-store"},body:JSON.stringify({role,subjectId,academicYear})});
  if (!response.ok) throw new Error("Institutional calendar unavailable");
  const data = await response.json();
  if (data?.ok !== true || data.academicYear !== academicYear || (data.startMonth !== 2 && data.startMonth !== 3)) throw new Error("Invalid institutional calendar");
  return data.startMonth;
}
export async function institutionCalendarReady(coreUrl) {
  try {
    const secret=process.env.TIZAPP_PARTICIPATION_READ_SECRET;
    const url=new URL(coreUrl);
    if (!secret || !/^[a-f0-9]{64}$/.test(secret) || url.protocol!=="https:" || url.username || url.password || url.search || url.hash || url.pathname!=="/") return false;
    const response=await fetch(new URL("/auth/internal/institution-calendar/probe",url),{method:"POST",redirect:"error",signal:AbortSignal.timeout(8000),headers:{Authorization:`Bearer ${secret}`,"Cache-Control":"no-store"}});
    if(!response.ok)return false;
    const data=await response.json();return data?.ok===true&&data.institutionCalendar==="v1";
  }catch{return false;}
}
