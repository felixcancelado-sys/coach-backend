import test from "node:test";
import assert from "node:assert/strict";
import { participationAuthorized, participationIdentity } from "./participation-read-auth.mjs";
const secret = "a".repeat(64);
test("internal auth fails closed", () => {
  assert.equal(participationAuthorized("Bearer " + secret, secret), true);
  for (const header of [undefined, "Bearer " + "b".repeat(64), "Bearer " + secret + "x", "Bearer " + "g".repeat(64), secret]) assert.equal(participationAuthorized(header, secret), false);
  assert.equal(participationAuthorized("Bearer " + secret, undefined), false);
  assert.equal(participationAuthorized("Bearer a", "a"), false);
});
test("internal subject scope", () => {
  const valid = { role: "family", subjectId: "student_1", academicYear: 2027 };
  assert.deepEqual(participationIdentity(valid), valid);
  assert.deepEqual(participationIdentity({...valid,role:"teacher"}), {...valid,role:"teacher"});
  for (const body of [null, [], {...valid,role:"manager"}, {...valid,academicYear:2026}, {...valid,academicYear:"2027"}, {...valid,subjectId:"../bad"}]) assert.equal(participationIdentity(body),null);
});
