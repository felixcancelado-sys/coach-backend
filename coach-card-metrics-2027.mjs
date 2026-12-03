import { cards } from "./coach-card-catalog-2027.mjs";
export const cardForMode = (mode, identity) => cards.find(c => c.mode === mode && (!c.staffOnly || identity?.kind === "staff"));
export function metricIdentity(jwt, token, key) {
  if (!key || typeof token !== "string" || !token || token.length > 8192) return null;
  for (const kind of ["student", "staff"]) {
    try {
      const p = jwt.verify(token, key, {issuer:"tizapp-coach-backend", audience:`tizapp-${kind}-practice`, algorithms:["HS256"]});
      const id = kind === "student" ? p.tizappStudentId : p.staffAccountId;
      if (p.purpose !== `${kind}-practice` || p.academicYear !== 2027 || !Number.isFinite(p.exp) || typeof id !== "string" || !id || p.sub !== id) continue;
      if (kind === "student" ? p.role !== "student" : !["teacher","manager","big_admin"].includes(p.role)) continue;
      return {kind,id,role:p.role,year:2027};
    } catch {}
  }
  return null;
}
export async function initCardMetrics(pool) {
  if (!pool) return false;
  await pool.query(`CREATE TABLE IF NOT EXISTS coach_card_practices_2027 (
    session_id TEXT PRIMARY KEY, account_kind TEXT NOT NULL CHECK (account_kind IN ('student','staff')),
    account_id TEXT NOT NULL, academic_year INT NOT NULL, card_id TEXT NOT NULL,
    category TEXT NOT NULL, started_at TIMESTAMPTZ NOT NULL, practiced_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  ); CREATE INDEX IF NOT EXISTS idx_coach_card_practices_account ON coach_card_practices_2027(account_kind,account_id,academic_year,card_id,practiced_at);`);
  return true;
}
export async function readCardMetrics(pool, identity) {
  const result = await pool.query(`SELECT card_id, COUNT(*)::int AS count FROM coach_card_practices_2027 WHERE account_kind=$1 AND account_id=$2 AND academic_year=$3 GROUP BY card_id`, [identity.kind,identity.id,identity.year]);
  const allowed = new Set(cards.filter(c => !c.staffOnly || identity.kind === "staff").map(c=>c.id));
  return Object.fromEntries(result.rows.filter(r=>allowed.has(r.card_id)).map(r=>[r.card_id,Number(r.count)]));
}
export async function recordCardPractice(pool, practice) {
  const identity = practice.cardIdentity, card = practice.card;
  if (!pool || !identity || !card || !practice.receivedAudio || practice.cardRecorded || practice.cardWriting) return null;
  practice.cardWriting = true;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    // Serialize increments for one account/card, including simultaneous devices.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [JSON.stringify([identity.kind,identity.id,identity.year,card.id])]);
    const inserted = await client.query(`INSERT INTO coach_card_practices_2027(session_id,account_kind,account_id,academic_year,card_id,category,started_at) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(session_id) DO NOTHING RETURNING session_id`, [practice.id,identity.kind,identity.id,identity.year,card.id,card.category,practice.startedAt]);
    const result = await client.query(`SELECT COUNT(*)::int AS count FROM coach_card_practices_2027 WHERE account_kind=$1 AND account_id=$2 AND academic_year=$3 AND card_id=$4`, [identity.kind,identity.id,identity.year,card.id]);
    await client.query("COMMIT");
    practice.cardRecorded = true;
    return {cardId:card.id,count:Number(result.rows[0].count),earned:inserted.rowCount === 1};
  } catch (e) {
    if (client) await client.query("ROLLBACK").catch(()=>{});
    throw e;
  } finally { client?.release(); practice.cardWriting = false; }
}
