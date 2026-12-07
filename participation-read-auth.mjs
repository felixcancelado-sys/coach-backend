import { timingSafeEqual } from "node:crypto";

export function participationAuthorized(header, secret) {
  if (typeof secret !== "string" || !/^[a-f0-9]{64}$/.test(secret) || typeof header !== "string" || !/^Bearer [a-f0-9]{64}$/.test(header)) return false;
  return timingSafeEqual(Buffer.from(header.slice(7), "hex"), Buffer.from(secret, "hex"));
}

export function participationIdentity(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const { role, subjectId, academicYear } = body;
  if ((role !== "family" && role !== "teacher") || typeof subjectId !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(subjectId) || typeof academicYear !== "number" || !Number.isInteger(academicYear) || academicYear < 2027 || academicYear > 2099) return null;
  return { role, subjectId, academicYear };
}
