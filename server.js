import { readInstitutionStartMonth, institutionCalendarReady } from "./institution-calendar.mjs";
import { qaClassroomDate } from "./coach-qa-clock.mjs";
import http from "http";
import { catalogVisualAllowed, emitCatalogVisual } from "./coach-visual-catalog.mjs";
import { cardForMode, metricIdentity, initCardMetrics, readCardMetrics, recordCardPractice } from "./coach-card-metrics-2027.mjs";
import { readCoachGoals } from "./coach-participation-goals.mjs";
import { readCoachClosedRanking } from "./coach-integral-ranking.mjs";
import { participationAuthorized, participationIdentity } from "./participation-read-auth.mjs";
import crypto from "crypto";
import { WebSocketServer } from "ws";
import { GoogleGenAI, Modality } from "@google/genai";
import pg from "pg";
import jwt from "jsonwebtoken";
import { initReportEmailTable, createReportEmailDelivery } from "./evaluation2027.email.mjs";

import {
  initEvaluations2027Table
} from "./evaluation2027.mjs";

import {
  createMyBookParticipationClient
} from "./evaluation2027.participation.mjs";

import {
  createEvaluationHttpService,
  readEvaluationRequest
} from "./evaluation2027.http.mjs";

import {
  EvaluationError
} from "./evaluation2027.persistence.mjs";

import { buildPrompt, fallbackItemsForTopic } from "./src/coach/coachPrompt.js";
const { Pool } = pg;

const PORT = process.env.PORT || 8080;

/* =========================
   PLATAFORMA MTBP REST (Railway)
   ========================= */

const MOODLE_BASE_URL = process.env.MOODLE_BASE_URL; // ej: https://myteam.tizapp.fun
const MOODLE_WSTOKEN = process.env.MOODLE_WSTOKEN; // token MTBP_EVAL
const EVAL_API_KEY = process.env.EVAL_API_KEY; // opcional
const DATABASE_URL = process.env.DATABASE_URL;
const COACH_PROGRESS_KEY = process.env.COACH_PROGRESS_KEY;

/* =========================
   POSTGRES / REPORT CARDS
   ========================= */

const pool = DATABASE_URL
  ? new Pool({
      connectionString: DATABASE_URL,
    })
  : null;

// Respaldo temporal si DATABASE_URL no existe.
// En Railway producción debe usarse Postgres.
const MEMORY_REPORT_CARDS = new Map();

async function initReportCardsTable() {
  if (!pool) {
    console.warn("⚠️ DATABASE_URL no existe. Usando memoria temporal para report cards.");
    return;
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS report_cards (
      report_id TEXT PRIMARY KEY,
      report JSONB NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  console.log("✅ report_cards table ready");
}


async function initCoachAccessLogsTable() {
  if (!pool) {
    console.warn("?? DATABASE_URL no existe. No se crear?n logs de Coach.");
    return;
  }

  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS coach_practice_sessions (
        id TEXT PRIMARY KEY,
        tizapp_student_id TEXT NOT NULL,
        started_at TIMESTAMPTZ NOT NULL,
        practiced_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_coach_practice_student_date
        ON coach_practice_sessions (
          tizapp_student_id,
          practiced_at DESC
        );
    `);

    console.log("coach_practice_sessions table ready");
  } catch {
    console.error("Practice tracking storage unavailable");
  }

  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS coach_sso_accesses (
        id TEXT PRIMARY KEY,
        tizapp_student_id TEXT NOT NULL,
        accessed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_coach_sso_student_date
        ON coach_sso_accesses (
          tizapp_student_id,
          accessed_at DESC
        );
    `);

    console.log("coach_sso_accesses table ready");
  } catch {
    console.error("SSO access storage unavailable");
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS coach_access_logs (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL DEFAULT 'MYBOOK_2026',
      allowed BOOLEAN NOT NULL DEFAULT FALSE,
      reason TEXT,
      pin_hash TEXT,
      student_id TEXT,
      student_display_name TEXT,
      guardian_email TEXT,
      guardian_name TEXT,
      institution_id TEXT,
      institution_name TEXT,
      institution_slug TEXT,
      grade_id TEXT,
      grade_name TEXT,
      grade_slug TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_coach_access_logs_student_created
      ON coach_access_logs (student_id, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_coach_access_logs_allowed_created
      ON coach_access_logs (allowed, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_coach_access_logs_institution_grade
      ON coach_access_logs (institution_id, grade_id);
  `);

  console.log("? coach_access_logs table ready");
}

async function saveReportCard(reportId, report) {
  const savedReport = {
    ...report,
    reportId,
    updatedAtISO: new Date().toISOString(),
  };

  if (!pool) {
    MEMORY_REPORT_CARDS.set(reportId, savedReport);
    return savedReport;
  }

  await pool.query(
    `
    INSERT INTO report_cards (report_id, report, created_at, updated_at)
    VALUES ($1, $2::jsonb, NOW(), NOW())
    ON CONFLICT (report_id)
    DO UPDATE SET
      report = EXCLUDED.report,
      updated_at = NOW();
    `,
    [reportId, JSON.stringify(savedReport)]
  );

  return savedReport;
}

async function getReportCard(reportId) {
  if (!pool) {
    return MEMORY_REPORT_CARDS.get(reportId) || null;
  }

  const result = await pool.query(
    `SELECT report FROM report_cards WHERE report_id = $1 LIMIT 1;`,
    [reportId]
  );

  return result.rows[0]?.report || null;
}

/* =========================
   HELPERS
   ========================= */

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, x-api-key",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  };
}

function json(res, status, obj) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    ...corsHeaders(),
  });
  res.end(JSON.stringify(obj));
}

function normalizeName(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[–—−]/g, "-")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function detectFinalClosing(text) {
  const t = normalizeName(text)
    .replace(/[^a-z0-9\s-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  return (
    t.includes("well done and see you in the next training") ||
    (t.includes("well done") && t.includes("see you in the next training")) ||
    t.includes("see you in the next training")
  );
}

async function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (ch) => (raw += ch));
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

async function moodleCall(wsfunction, paramsObj) {
  if (!MOODLE_BASE_URL || !MOODLE_WSTOKEN) {
    throw new Error("Faltan MOODLE_BASE_URL o MOODLE_WSTOKEN en Railway");
  }

  const url = `${MOODLE_BASE_URL}/webservice/rest/server.php`;

  const body = new URLSearchParams({
    wstoken: MOODLE_WSTOKEN,
    wsfunction,
    moodlewsrestformat: "json",
  });

  for (const [k, v] of Object.entries(paramsObj || {})) {
    body.append(k, String(v));
  }

  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });

  const data = await r.json();

  if (data && data.exception) {
    throw new Error(`${data.exception}: ${data.message || "Error Plataforma MTBP WS"}`);
  }

  return data;
}


function normalizeFamilyPin(value) {
  return String(value || "")
    .trim()
    .replace(/[^A-Za-z0-9]/g, "");
}


function hashFamilyPin(pin) {
  return crypto.createHash("sha256").update(String(pin || "")).digest("hex");
}

// BEGIN TIZAPP STAFF PRACTICE

const staffPracticeRoles = [
  "teacher",
  "manager",
  "big_admin",
];

function isStaffPracticeTopic(topic) {
  return typeof topic === "string" &&
    /^Y1 (Verbos|Instrucciones|PV[1-4] Entrenamiento$)/i.test(topic.trim());
}

function createStaffPracticeToken(payload, signingKey) {
  return jwt.sign(
    {
      purpose: "staff-practice",
      academicYear: 2027,
      role: payload.role,
      staffAccountId: payload.staffAccountId,
    },
    signingKey,
    {
      algorithm: "HS256",
      issuer: "tizapp-coach-backend",
      audience: "tizapp-staff-practice",
      subject: payload.staffAccountId,
      expiresIn: "15m",
    }
  );
}

function validateStaffPracticeToken(token, signingKey) {
  if (!signingKey || typeof token !== "string" || !token) {
    return false;
  }

  try {
    const payload = jwt.verify(token, signingKey, {
      issuer: "tizapp-coach-backend",
      audience: "tizapp-staff-practice",
      algorithms: ["HS256"],
    });

    return (
      typeof payload === "object" &&
      payload.purpose === "staff-practice" &&
      staffPracticeRoles.includes(payload.role) &&
      typeof payload.staffAccountId === "string" &&
      !!payload.staffAccountId &&
      payload.sub === payload.staffAccountId &&
      Number.isFinite(payload.exp)
    );
  } catch {
    return false;
  }
}

// END TIZAPP STAFF PRACTICE

// BEGIN TIZAPP STUDENT PRACTICE

function createStudentPracticeToken(payload, signingKey) {
  if (
    payload.role !== "student" ||
    typeof payload.studentId !== "string" ||
    !payload.studentId ||
    payload.sub !== payload.studentId
  ) {
    return null;
  }

  return jwt.sign(
    {
      purpose: "student-practice",
      academicYear: payload.academicYear?.year ?? null,
      role: "student",
      tizappStudentId: payload.studentId,
    },
    signingKey,
    {
      algorithm: "HS256",
      issuer: "tizapp-coach-backend",
      audience: "tizapp-student-practice",
      subject: payload.studentId,
      expiresIn: "15m",
    }
  );
}

function validateStudentPracticeToken(
  token,
  signingKey,
  allowExpiredProof = false
) {
  if (!signingKey || typeof token !== "string" || !token) {
    return null;
  }

  try {
    const payload = jwt.verify(token, signingKey, {
      issuer: "tizapp-coach-backend",
      audience: "tizapp-student-practice",
      algorithms: ["HS256"],
      ignoreExpiration: allowExpiredProof === true,
    });

    if (
      typeof payload !== "object" ||
      payload.purpose !== "student-practice" ||
      payload.role !== "student" ||
      typeof payload.tizappStudentId !== "string" ||
      !payload.tizappStudentId ||
      payload.sub !== payload.tizappStudentId ||
      !Number.isFinite(payload.exp)
    ) {
      return null;
    }

    return payload.tizappStudentId;
  } catch {
    return null;
  }
}

// END TIZAPP STUDENT PRACTICE

const COACH_PROGRESS_CORE_URL = (
  process.env.TIZAPP_PROGRESS_CORE_URL?.trim() ||
  "https://felixcancelado-sys-tizapp-enrollment-core-production.up.railway.app"
).replace(/\/+$/, "");

const COACH_PROGRESS_TIMEZONE =
  process.env.COACH_PROGRESS_TIMEZONE?.trim() ||
  "America/Bogota";

async function callCoachProgressCore(operation, body, kind = "progress") {
  try {
    const response = await fetch(
      `${COACH_PROGRESS_CORE_URL}/auth/staff/${kind}/${operation}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
        redirect: "error",
      }
    );

    if (
      response.status === 401 ||
      response.status === 403
    ) {
      return {
        status: 403,
        payload: {
          ok: false,
          error: "Acceso denegado o sesion vencida.",
        },
      };
    }

    if (!response.ok) {
      return {
        status: 502,
        payload: {
          ok: false,
          error: "Error consultando Enrollment Core.",
        },
      };
    }

    return {
      status: 200,
      payload: await response.json(),
    };
  } catch {
    return {
      status: 503,
      payload: {
        ok: false,
        error: "Servicio institucional no disponible.",
      },
    };
  }
}

async function getCoachAnalytics(progressToken, scope, days, endMs, simple = false) {
  const requestedEndMs = endMs;
  if (![7, 30, 365].includes(days) || !Number.isSafeInteger(endMs) || Math.abs(Date.now() - endMs) > 600000) {
    return { status: 400, payload: { error: "Periodo no valido." } };
  }
  if (
    typeof progressToken !== "string" ||
    !progressToken
  ) {
    return {
      status: 403,
      payload: {
        ok: false,
        error: "Credencial requerida.",
      },
    };
  }

  if (
    !scope ||
    !["institutionId", "academicYearId", "gradeId"]
      .every(key =>
        typeof scope[key] === "string" &&
        scope[key].length > 0
      )
  ) {
    return {
      status: 400,
      payload: {
        ok: false,
        error: "Salon requerido.",
      },
    };
  }

  const authorization = await callCoachProgressCore(
    "scope",
    {
      progressToken,
      scope: {
        institutionId: scope.institutionId,
        academicYearId: scope.academicYearId,
        gradeId: scope.gradeId,
      },
    }
  );

  if (authorization.status !== 200) {
    return authorization;
  }

  const classroom = authorization.payload?.classroom;
  const students = authorization.payload?.students;

  if (
    !classroom ||
    classroom.institutionId !== scope.institutionId ||
    classroom.academicYearId !== scope.academicYearId ||
    classroom.gradeId !== scope.gradeId ||
    classroom.academicYear?.year !== 2027 ||
    typeof classroom.institution?.name !== "string" ||
    typeof classroom.grade?.displayName !== "string" ||
    !Array.isArray(students) ||
    !students.every(student =>
      student &&
      typeof student.id === "string" &&
      student.id.length > 0 &&
      typeof student.firstName === "string" &&
      typeof student.lastName === "string"
    )
  ) {
    return {
      status: 502,
      payload: {
        ok: false,
        error: "Respuesta institucional invalida.",
      },
    };
  }

  if (!pool) {
    return {
      status: 503,
      payload: {
        ok: false,
        error: "Registros de progreso no disponibles.",
      },
    };
  }

  const ids = [...new Set(
    students.map(student => student.id)
  )];
  const qaDate = qaClassroomDate(classroom.institutionId, ids);
  if (qaDate) endMs = qaDate.getTime();

  try {
    const result = await pool.query(`
      WITH practices AS (
        SELECT tizapp_student_id, COUNT(*) FILTER (WHERE practiced_at >= $2 AND practiced_at < $3)::int AS count,
          MAX(practiced_at) FILTER (WHERE practiced_at >= $2 AND practiced_at < $3) AS last_at
        FROM coach_practice_sessions WHERE tizapp_student_id = ANY($1::text[]) GROUP BY tizapp_student_id
      ), accesses AS (
        SELECT DISTINCT tizapp_student_id FROM coach_sso_accesses WHERE tizapp_student_id = ANY($1::text[])
      )
      SELECT u.student_id, p.count, p.last_at,
        (a.tizapp_student_id IS NOT NULL OR p.tizapp_student_id IS NOT NULL) AS known
      FROM unnest($1::text[]) u(student_id)
      LEFT JOIN practices p ON p.tizapp_student_id = u.student_id
      LEFT JOIN accesses a ON a.tizapp_student_id = u.student_id
    `, [ids, new Date(endMs - days * 86400000), new Date(endMs)]);
    const bucketDays = days === 7 ? 1 : days === 30 ? 7 : 30;
    const fromMs = endMs - days * 86400000;
    const weekdayResult = simple && ids.length ? await pool.query(`
      SELECT EXTRACT(ISODOW FROM (practiced_at AT TIME ZONE 'America/Bogota'))::int AS weekday,
             COUNT(DISTINCT (tizapp_student_id, (practiced_at AT TIME ZONE 'America/Bogota')::date))::int AS active
      FROM coach_practice_sessions
      WHERE tizapp_student_id = ANY($1::text[]) AND practiced_at >= $2 AND practiced_at < $3
      GROUP BY 1 ORDER BY 1
    `, [ids, new Date(fromMs), new Date(endMs)]) : { rows: [] };
    const weekdays = simple ? Array.from({ length: 7 }, (_, index) => ({ weekday: index + 1, active: weekdayResult.rows.find(row => row.weekday === index + 1)?.active ?? 0 })) : undefined;
    const trendResult = simple ? { rows: [] } : await pool.query(`
      SELECT FLOOR(EXTRACT(EPOCH FROM (practiced_at - $2::timestamptz)) / $4::double precision)::int AS bucket,
             COUNT(DISTINCT tizapp_student_id)::int AS active
      FROM coach_practice_sessions
      WHERE tizapp_student_id = ANY($1::text[]) AND practiced_at >= $2 AND practiced_at < $3
      GROUP BY 1 ORDER BY 1
    `, [ids, new Date(fromMs), new Date(endMs), bucketDays * 86400]);
    const trendMap = new Map(trendResult.rows.map(row => [row.bucket, row.active]));
    const trend = simple ? [] : Array.from({ length: Math.ceil(days / bucketDays) }, (_, index) => ({
      startMs: fromMs + index * bucketDays * 86400000,
      endMs: Math.min(endMs, fromMs + (index + 1) * bucketDays * 86400000),
      active: trendMap.get(index) ?? 0,
    }));
    let ranking = null;
    if (simple && typeof classroom.grade?.code === 'string' && classroom.grade.code.trim().toUpperCase().startsWith('TRA')) {
      try { const startMonth = await readInstitutionStartMonth(COACH_PROGRESS_CORE_URL,"institution",classroom.institutionId,classroom.academicYear.year); ranking = await readCoachClosedRanking(pool, classroom.academicYear.year, qaDate ?? new Date(Math.min(endMs, Date.now())), ids,startMonth); }
      catch { /* Preserve existing Analytics; unknown is not zero. */ }
    }
    const byId = new Map(result.rows.map(row => [row.student_id, row]));
    return { status: 200, payload: { days, endMs: requestedEndMs, ...(qaDate ? { simulatedAt: qaDate.toISOString() } : {}), trend, weekdays, ranking, rows: students.map(student => {
      const row = byId.get(student.id);
      return { studentId: student.id, name: `${student.firstName} ${student.lastName}`.trim(),
        coverage: row?.known ? "KNOWN" : "NO_RECORD", count: row?.known ? Number(row.count ?? 0) : null,
        lastAt: row?.last_at ?? null };
    }) } };
  } catch {
    return { status: 503, payload: { error: "No pudimos consultar Analytics de My Coach." } };
  }
}

async function getCoachStaffProgress(progressToken, scope) {
  if (
    typeof progressToken !== "string" ||
    !progressToken
  ) {
    return {
      status: 403,
      payload: {
        ok: false,
        error: "Credencial requerida.",
      },
    };
  }

  if (
    !scope ||
    !["institutionId", "academicYearId", "gradeId"]
      .every(key =>
        typeof scope[key] === "string" &&
        scope[key].length > 0
      )
  ) {
    return {
      status: 400,
      payload: {
        ok: false,
        error: "Salon requerido.",
      },
    };
  }

  const authorization = await callCoachProgressCore(
    "scope",
    {
      progressToken,
      scope: {
        institutionId: scope.institutionId,
        academicYearId: scope.academicYearId,
        gradeId: scope.gradeId,
      },
    }
  );

  if (authorization.status !== 200) {
    return authorization;
  }

  const classroom = authorization.payload?.classroom;
  const students = authorization.payload?.students;

  if (
    !classroom ||
    classroom.institutionId !== scope.institutionId ||
    classroom.academicYearId !== scope.academicYearId ||
    classroom.gradeId !== scope.gradeId ||
    classroom.academicYear?.year !== 2027 ||
    typeof classroom.institution?.name !== "string" ||
    typeof classroom.grade?.displayName !== "string" ||
    !Array.isArray(students) ||
    !students.every(student =>
      student &&
      typeof student.id === "string" &&
      student.id.length > 0 &&
      typeof student.firstName === "string" &&
      typeof student.lastName === "string"
    )
  ) {
    return {
      status: 502,
      payload: {
        ok: false,
        error: "Respuesta institucional invalida.",
      },
    };
  }

  if (!pool) {
    return {
      status: 503,
      payload: {
        ok: false,
        error: "Registros de progreso no disponibles.",
      },
    };
  }

  const ids = [...new Set(
    students.map(student => student.id)
  )];

  const dailyLimit = 3;

  try {
    const result = await pool.query(`
      WITH day_boundary AS (
        SELECT (
          date_trunc(
            'day',
            NOW() AT TIME ZONE $2::text
          ) AT TIME ZONE $2::text
        ) AS day_start
      ),

      accesses AS (
        SELECT
          tizapp_student_id,
          COUNT(*)::int AS total_accesses,
          MAX(accessed_at) AS last_entry_at,
          COUNT(*) FILTER (
            WHERE accessed_at >= day_start
          )::int AS accesses_today
        FROM coach_sso_accesses
        CROSS JOIN day_boundary
        WHERE tizapp_student_id = ANY($1::text[])
        GROUP BY tizapp_student_id
      ),

      practices AS (
        SELECT
          tizapp_student_id,
          COUNT(*)::int AS total_practices,
          MAX(practiced_at) AS last_practice_at,
          COUNT(*) FILTER (
            WHERE practiced_at >= day_start
          )::int AS sessions_today
        FROM coach_practice_sessions
        CROSS JOIN day_boundary
        WHERE tizapp_student_id = ANY($1::text[])
        GROUP BY tizapp_student_id
      )

      SELECT
        authorized.student_id,
        COALESCE(a.total_accesses, 0) AS total_accesses,
        COALESCE(a.accesses_today, 0) AS accesses_today,
        a.last_entry_at,
        COALESCE(p.total_practices, 0) AS total_practices,
        COALESCE(p.sessions_today, 0) AS sessions_today,
        p.last_practice_at

      FROM unnest($1::text[]) AS authorized(student_id)

      LEFT JOIN accesses a
        ON a.tizapp_student_id = authorized.student_id

      LEFT JOIN practices p
        ON p.tizapp_student_id = authorized.student_id
    `, [
      ids,
      COACH_PROGRESS_TIMEZONE,
    ]);

    const metrics = new Map(
      result.rows.map(row => [row.student_id, row])
    );

    const rows = students.map(student => {
      const row = metrics.get(student.id) || {};

      const sessionsToday =
        Number(row.sessions_today || 0);

      return {
        studentId: student.id,
        studentName:
          `${student.firstName} ${student.lastName}`.trim(),

        institution: {
          name: classroom.institution.name,
        },

        grade: {
          name: classroom.grade.displayName,
        },

        lastEntryAt: row.last_entry_at || null,
        lastPracticeAt: row.last_practice_at || null,

        accessesToday:
          Number(row.accesses_today || 0),

        sessionsToday,
        dailyLimit,

        completedDailySessions:
          sessionsToday >= dailyLimit,

        totalAccesses:
          Number(row.total_accesses || 0),

        totalPractices:
          Number(row.total_practices || 0),

        usageRank: 0,
      };
    });

    rows.sort((a, b) =>
      b.totalPractices - a.totalPractices ||
      a.studentName.localeCompare(b.studentName)
    );

    let rank = 0;
    let previousTotal = -1;

    rows.forEach((row, index) => {
      if (row.totalPractices !== previousTotal) {
        rank = index + 1;
        previousTotal = row.totalPractices;
      }

      row.usageRank =
        row.totalPractices > 0 ? rank : 0;
    });

    const lastEntryAt = rows
      .map(row => row.lastEntryAt)
      .filter(Boolean)
      .sort((a, b) =>
        new Date(b).getTime() - new Date(a).getTime()
      )[0] || null;

    return {
      status: 200,
      payload: {
        ok: true,
        source: "TIZAPP_2027",
        academicYear: 2027,
        timezone: COACH_PROGRESS_TIMEZONE,
        generatedAt: new Date().toISOString(),

        institution: classroom.institution.name,
        group: classroom.grade.displayName,

        summary: {
          totalStudents: rows.length,

          activeToday: rows.filter(
            row => row.accessesToday > 0
          ).length,

          practicedToday: rows.filter(
            row => row.sessionsToday > 0
          ).length,

          completedThreeSessionsToday: rows.filter(
            row => row.completedDailySessions
          ).length,

          totalPractices: rows.reduce(
            (sum, row) => sum + row.totalPractices,
            0
          ),

          lastEntryAt,
        },

        students: rows,
      },
    };
  } catch {
    return {
      status: 503,
      payload: {
        ok: false,
        error: "No pudimos consultar los registros.",
      },
    };
  }
}

async function recordStudentSsoAccess(payload) {
  if (
    !pool ||
    payload.role !== "student" ||
    typeof payload.studentId !== "string" ||
    !payload.studentId ||
    payload.sub !== payload.studentId
  ) {
    return;
  }

  try {
    const accessId = crypto
      .createHash("sha256")
      .update(JSON.stringify(payload))
      .digest("hex");

    await pool.query(
      `
        INSERT INTO coach_sso_accesses (
          id,
          tizapp_student_id,
          accessed_at
        )
        VALUES ($1, $2, NOW())
        ON CONFLICT (id) DO NOTHING
      `,
      [
        accessId,
        payload.studentId,
      ]
    );
  } catch {
    console.error("SSO access tracking failed");
  }
}

async function recordStudentPractice(practice) {
  if (
    !pool ||
    !practice ||
    !practice.studentId ||
    !practice.receivedAudio ||
    practice.recorded ||
    practice.writing
  ) {
    return;
  }

  practice.writing = true;

  try {
    await pool.query(
      `
        INSERT INTO coach_practice_sessions (
          id,
          tizapp_student_id,
          started_at,
          practiced_at
        )
        VALUES ($1, $2, $3, NOW())
        ON CONFLICT (id) DO NOTHING
      `,
      [
        practice.id,
        practice.studentId,
        practice.startedAt,
      ]
    );

    practice.recorded = true;
  } catch {
    console.error("Practice tracking write failed");
  } finally {
    practice.writing = false;
  }
}

async function logCoachAccessAttempt({ pin, allowed, reason, row }) {
  if (!pool) return;

  await pool.query(
    `
      INSERT INTO coach_access_logs (
        id,
        source,
        allowed,
        reason,
        pin_hash,
        student_id,
        student_display_name,
        guardian_email,
        guardian_name,
        institution_id,
        institution_name,
        institution_slug,
        grade_id,
        grade_name,
        grade_slug,
        created_at
      )
      VALUES (
        $1, 'MYBOOK_2026', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, NOW()
      )
    `,
    [
      crypto.randomUUID(),
      Boolean(allowed),
      reason || null,
      pin ? hashFamilyPin(pin) : null,
      row?.studentId || null,
      row?.displayName || null,
      row?.guardianEmail || null,
      row?.guardianName || null,
      row?.institutionId || null,
      row?.institutionName || null,
      row?.institutionSlug || null,
      row?.gradeId || null,
      row?.gradeName || null,
      row?.gradeSlug || null,
    ]
  );
}

async function coachSessionsUsedToday(studentId) {
  if (!pool || !studentId) return 0;

  const result = await pool.query(
    `
      SELECT COUNT(*)::int AS count
      FROM coach_access_logs
      WHERE allowed = TRUE
        AND source = 'MYBOOK_2026'
        AND student_id = $1
        AND created_at >= date_trunc('day', NOW())
    `,
    [studentId]
  );

  return Number(result.rows[0]?.count || 0);
}

function maskEmail(email) {
  const value = String(email || "");
  const [name, domain] = value.split("@");

  if (!name || !domain) return value ? "***" : "";

  return `${name.slice(0, 2)}***@${domain}`;
}

async function getCoachProgressSummary() {
  if (!pool) {
    return {
      ok: false,
      reason: "DATABASE_NOT_CONFIGURED",
    };
  }

  const result = await pool.query(`
    WITH base AS (
      SELECT
        fac."studentId" AS student_id,
        fac."guardianEmail" AS guardian_email,
        fac."guardianName" AS guardian_name,
        s."displayName" AS student_display_name,
        s."firstName" AS first_name,
        s."lastName" AS last_name,
        i."id" AS institution_id,
        i."name" AS institution_name,
        i."slug" AS institution_slug,
        g."id" AS grade_id,
        g."name" AS grade_name,
        g."slug" AS grade_slug
      FROM "family_access_codes" fac
      JOIN "students" s ON s."id" = fac."studentId"
      JOIN "institutions" i ON i."id" = s."institutionId"
      JOIN "grades" g ON g."id" = s."gradeId"
      WHERE fac."isActive" = TRUE
        AND s."isActive" = TRUE
    ),
    stats AS (
      SELECT
        student_id,
        COUNT(*) FILTER (WHERE allowed = TRUE)::int AS total_accesses,
        COUNT(*) FILTER (
          WHERE allowed = TRUE
            AND created_at >= date_trunc('day', NOW())
        )::int AS sessions_today,
        MAX(created_at) FILTER (WHERE allowed = TRUE) AS last_entry_at
      FROM coach_access_logs
      WHERE source = 'MYBOOK_2026'
      GROUP BY student_id
    ),
    ranked AS (
      SELECT
        base.*,
        COALESCE(stats.total_accesses, 0) AS total_accesses,
        COALESCE(stats.sessions_today, 0) AS sessions_today,
        stats.last_entry_at,
        ROW_NUMBER() OVER (
          ORDER BY
            COALESCE(stats.total_accesses, 0) DESC,
            stats.last_entry_at DESC NULLS LAST,
            base.student_display_name ASC
        )::int AS usage_rank
      FROM base
      LEFT JOIN stats ON stats.student_id = base.student_id
    )
    SELECT *
    FROM ranked
    ORDER BY usage_rank ASC;
  `);

  const students = result.rows.map((row) => ({
    studentId: row.student_id,
    studentName: row.student_display_name || [row.first_name, row.last_name].filter(Boolean).join(" "),
    guardianEmailMasked: maskEmail(row.guardian_email),
    guardianName: row.guardian_name,
    institution: {
      id: row.institution_id,
      name: row.institution_name,
      slug: row.institution_slug,
    },
    grade: {
      id: row.grade_id,
      name: row.grade_name,
      slug: row.grade_slug,
    },
    lastEntryAt: row.last_entry_at,
    sessionsToday: Number(row.sessions_today || 0),
    dailyLimit: 3,
    completedDailySessions: Number(row.sessions_today || 0) >= 3,
    totalAccesses: Number(row.total_accesses || 0),
    usageRank: Number(row.usage_rank || 0),
  }));

  const lastEntryAt =
    students
      .map((student) => student.lastEntryAt)
      .filter(Boolean)
      .sort()
      .at(-1) || null;

  return {
    ok: true,
    source: "MYBOOK_2026",
    generatedAt: new Date().toISOString(),
    summary: {
      totalStudents: students.length,
      activeToday: students.filter((student) => student.sessionsToday > 0).length,
      completedThreeSessionsToday: students.filter((student) => student.completedDailySessions).length,
      lastEntryAt,
    },
    students,
  };
}

async function validateMyBookFamilyPin(rawPin) {
  if (!pool) {
    return {
      allowed: false,
      reason: "DATABASE_NOT_CONFIGURED",
    };
  }

  const pin = normalizeFamilyPin(rawPin);

  if (!pin) {
    return {
      allowed: false,
      reason: "INVALID_PIN",
    };
  }

  const result = await pool.query(
    `
      SELECT
        fac."id" AS "familyAccessCodeId",
        fac."studentId",
        fac."guardianEmail",
        fac."guardianName",
        fac."isActive" AS "familyCodeIsActive",
        s."firstName",
        s."lastName",
        s."displayName",
        s."isActive" AS "studentIsActive",
        i."id" AS "institutionId",
        i."name" AS "institutionName",
        i."slug" AS "institutionSlug",
        g."id" AS "gradeId",
        g."name" AS "gradeName",
        g."slug" AS "gradeSlug"
      FROM "family_access_codes" fac
      JOIN "students" s ON s."id" = fac."studentId"
      JOIN "institutions" i ON i."id" = s."institutionId"
      JOIN "grades" g ON g."id" = s."gradeId"
      WHERE regexp_replace(fac."code", '[^A-Za-z0-9]', '', 'g') = $1
      LIMIT 1
    `,
    [pin]
  );

  const row = result.rows[0];

  if (!row) {
    await logCoachAccessAttempt({ pin, allowed: false, reason: "INVALID_PIN" });

    return {
      allowed: false,
      reason: "INVALID_PIN",
    };
  }

  if (!row.familyCodeIsActive) {
    await logCoachAccessAttempt({ pin, allowed: false, reason: "FAMILY_CODE_INACTIVE", row });

    return {
      allowed: false,
      reason: "FAMILY_CODE_INACTIVE",
    };
  }

  if (!row.studentIsActive) {
    await logCoachAccessAttempt({ pin, allowed: false, reason: "STUDENT_INACTIVE", row });

    return {
      allowed: false,
      reason: "STUDENT_INACTIVE",
    };
  }

  await pool.query(
    `
      UPDATE "family_access_codes"
      SET "lastUsedAt" = NOW(),
          "updatedAt" = NOW()
      WHERE "id" = $1
    `,
    [row.familyAccessCodeId]
  );

  await logCoachAccessAttempt({ pin, allowed: true, reason: null, row });
  const sessionsUsedToday = await coachSessionsUsedToday(row.studentId);

  return {
    allowed: true,
    source: "MYBOOK_2026",
    student: {
      id: row.studentId,
      firstName: row.firstName,
      lastName: row.lastName,
      displayName: row.displayName,
    },
    guardian: {
      email: row.guardianEmail,
      name: row.guardianName,
    },
    institution: {
      id: row.institutionId,
      name: row.institutionName,
      slug: row.institutionSlug,
    },
    grade: {
      id: row.gradeId,
      name: row.gradeName,
      slug: row.gradeSlug,
    },
    access: {
      dailyLimit: 3,
      sessionsUsedToday,
      sessionsRemainingToday: Math.max(0, 3 - sessionsUsedToday),
      completedDailySessions: sessionsUsedToday >= 3,
    },
  };
}

/* =========================
   HTTP SERVER
   ========================= */

const EVALUATION_2027_ENABLED =
  process.env.EVALUATION_2027_ENABLED === "true";

let evaluationApi = null;
let cardMetricsReady = false;

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders());
      return res.end();
    }

    const url = new URL(req.url || "/", "http://localhost");
    if (req.method === "GET" && url.pathname === "/institution-calendar-health") { res.setHeader("Cache-Control","no-store"); const ok=await institutionCalendarReady(COACH_PROGRESS_CORE_URL); return json(res,ok?200:503,{ok,institutionCalendar:"v1"}); }

    // Internal service-to-service read only; distinct from the student/staff practice tokens.
    if (url.pathname === "/coach/internal/participation-goals") {
      res.setHeader("Cache-Control", "no-store");
      if (req.method !== "POST") return json(res,405,{ok:false});
      if (!participationAuthorized(req.headers.authorization, process.env.TIZAPP_PARTICIPATION_READ_SECRET)) return json(res,403,{ok:false});
      let body;
      try { body = await readEvaluationRequest(req); }
      catch (e) { return json(res,e instanceof EvaluationError && e.status === 413 ? 413 : 400,{ok:false}); }
      const request = participationIdentity(body);
      if (!request) return json(res,400,{ok:false});
      if (!cardMetricsReady) return json(res,503,{ok:false});
      const identity = {kind:request.role === "family" ? "student" : "staff",role:request.role === "family" ? "student" : "teacher",id:request.subjectId,year:request.academicYear};
      try {
        const startMonth = identity.role === "student" || identity.role === "teacher" ? await readInstitutionStartMonth(COACH_PROGRESS_CORE_URL,identity.role === "student" ? "family" : "teacher",identity.id,identity.year) : 2;
        return json(res,200,await readCoachGoals(pool,{...identity,startMonth}));
      }
      catch { return json(res,503,{ok:false}); }
    }
    // BEGIN COACH PARTICIPATION GOALS
    if (url.pathname === "/coach/goals") {
      res.setHeader("Cache-Control", "no-store");
      if (req.method !== "POST") return json(res,405,{ok:false});
      let body;
      try { body = await readEvaluationRequest(req); }
      catch (e) { return json(res,e instanceof EvaluationError && e.status === 413 ? 413 : 400,{ok:false}); }
      const identity = metricIdentity(jwt, body?.practiceToken, process.env.TIZAPP_MODULE_LAUNCH_JWT_SECRET?.trim());
      if (!identity) return json(res,403,{ok:false});
      if (!cardMetricsReady) return json(res,503,{ok:false});
      try {
        const startMonth = identity.role === "student" || identity.role === "teacher" ? await readInstitutionStartMonth(COACH_PROGRESS_CORE_URL,identity.role === "student" ? "family" : "teacher",identity.id,identity.year) : 2;
        return json(res,200,await readCoachGoals(pool,{...identity,startMonth}));
      }
      catch { return json(res,503,{ok:false}); }
    }
    // END COACH PARTICIPATION GOALS

    if (req.method === "POST" && url.pathname === "/coach/2027/card-metrics") {
      res.setHeader("Cache-Control", "no-store");
      let body;
      try { body = await readEvaluationRequest(req); }
      catch (e) { return json(res,e instanceof EvaluationError && e.status === 413 ? 413 : 400,{ok:false}); }
      const identity = metricIdentity(jwt, body?.practiceToken, process.env.TIZAPP_MODULE_LAUNCH_JWT_SECRET?.trim());
      if (!identity) return json(res, 403, {ok:false});
      if (!cardMetricsReady) return json(res, 503, {ok:false});
      try { return json(res,200,{ok:true, academicYear:2027,counts:await readCardMetrics(pool,identity)}); }
      catch { return json(res,503,{ok:false}); }
    }

    /* =========================
       TIZAPP SSO / MY COACH
       ========================= */

    if (
      req.method === "POST" &&
      (
        url.pathname === "/tizapp/sso" ||
        url.pathname === "/tizapp/sso/renew-practice"
      )
    ) {
      res.setHeader("Cache-Control", "no-store");

      const renewPractice =
        url.pathname === "/tizapp/sso/renew-practice";
      const launchSecret = process.env.TIZAPP_MODULE_LAUNCH_JWT_SECRET?.trim();

      if (!launchSecret) {
        return json(res, 500, {
          ok: false,
          message: "TizApp module launch is not configured.",
        });
      }

      const body = await readJsonBody(req);
      const launchToken = String(body?.launchToken ?? "").trim();

      if (!launchToken) {
        return json(res, 400, {
          ok: false,
          message: "Launch token is required.",
        });
      }

      let payload;

      try {
        const decoded = jwt.verify(launchToken, launchSecret, {
          issuer: "tizapp-enrollment-core",
          audience: "my-team-coach",
          algorithms: ["HS256"],
        });

        if (typeof decoded === "string") {
          return json(res, 401, {
            ok: false,
            message: "Invalid launch token.",
          });
        }

        payload = decoded;
      } catch {
        return json(res, 401, {
          ok: false,
          message: "Invalid or expired launch token.",
        });
      }

      const allowedRoles = [
        "student",
        "teacher",
        "manager",
        "big_admin",
      ];

      if (
        payload.purpose !== "module-launch" ||
        payload.module !== "MY_COACH" ||
        payload.productCode !== "MY_TEAM_BP" ||
        !allowedRoles.includes(payload.role)
      ) {
        return json(res, 401, {
          ok: false,
          message: "Invalid launch context.",
        });
      }

      if (renewPractice) {
        const previousStudentId =
          validateStudentPracticeToken(
            body?.previousPracticeToken,
            launchSecret,
            true
          );

        if (
          payload.role !== "student" ||
          !Number.isFinite(payload.exp) ||
          !previousStudentId ||
          previousStudentId !== payload.studentId ||
          body?.expectedStudentId !== payload.studentId
        ) {
          return json(res, 403, {
            ok: false,
            message: "No se pudo renovar la credencial del estudiante.",
          });
        }
      }

      if (payload.role === "student") {
        if (
          !payload.studentId ||
          payload.sub !== payload.studentId
        ) {
          return json(res, 401, {
            ok: false,
            message: "Invalid student launch context.",
          });
        }

        if (!renewPractice) {
          void recordStudentSsoAccess(payload);
        }

        return json(res, 200, {
          ok: true,
          studentPracticeExpiresInSeconds: 900,
          studentPracticeToken: createStudentPracticeToken(
            payload,
            launchSecret
          ),
          student: {
            id: payload.studentId,
            firstName: payload.firstName || "",
            gender: payload.gender === "MALE" || payload.gender === "FEMALE" ? payload.gender : null,
            lastName: payload.lastName || "",
            displayName: [payload.firstName, payload.lastName]
              .filter(Boolean)
              .join(" ")
              .trim(),
            role: payload.role,
            institution: payload.institution || null,
            grade: payload.grade || null,
            academicYear: payload.academicYear || null,
          },
        });
      }

      if (
        !payload.staffAccountId ||
        payload.sub !== payload.staffAccountId
      ) {
        return json(res, 401, {
          ok: false,
          message: "Invalid staff launch context.",
        });
      }

      return json(res, 200, {
        ok: true,
        staffPracticeToken: createStaffPracticeToken(
          payload,
          launchSecret
        ),
        student: {
          id: payload.staffAccountId,
          firstName: payload.fullName || "",
          gender: payload.gender === "MALE" || payload.gender === "FEMALE" ? payload.gender : null,
          lastName: "",
          displayName: payload.fullName || "",
          role: payload.role,
          institution: payload.institution || null,
          grade: null,
          academicYear: null,
        },
      });
    }

    /* =========================
       COACH ACCESS / MY BOOK PIN
       ========================= */

    if (
      req.method === "POST" &&
      url.pathname === "/coach/staff/progress/session"
    ) {
      res.setHeader("Cache-Control", "no-store");

      const body = await readJsonBody(req);

      if (
        typeof body?.launchToken !== "string" ||
        !body.launchToken
      ) {
        return json(res, 403, {
          ok: false,
          error: "Credencial requerida.",
        });
      }

      const result = await callCoachProgressCore(
        "session",
        { launchToken: body.launchToken }
      );

      return json(res, result.status, result.payload);
    }

    if (
      req.method === "POST" &&
      url.pathname === "/coach/staff/progress/classrooms"
    ) {
      res.setHeader("Cache-Control", "no-store");

      const body = await readJsonBody(req);

      if (
        typeof body?.progressToken !== "string" ||
        !body.progressToken
      ) {
        return json(res, 403, {
          ok: false,
          error: "Credencial requerida.",
        });
      }

      const result = await callCoachProgressCore(
        "scope",
        { progressToken: body.progressToken }
      );

      return json(res, result.status, result.payload);
    }

    if (req.method === "POST" && url.pathname === "/coach/staff/analytics/participation") {
      res.setHeader("Cache-Control", "no-store");
      let body;
      try { body = await readJsonBody(req); }
      catch { return json(res, 400, { error: "Solicitud invalida." }); }
      const result = await getCoachAnalytics(body?.progressToken, body?.scope, body?.days, body?.endMs, body?.simple === true);
      return json(res, result.status, result.payload);
    }

    if (
      req.method === "POST" &&
      url.pathname === "/coach/staff/progress/data"
    ) {
      res.setHeader("Cache-Control", "no-store");

      const body = await readJsonBody(req);

      const result = await getCoachStaffProgress(
        body?.progressToken,
        body?.scope
      );

      return json(res, result.status, result.payload);
    }

    /* =========================
       EVALUATIONS 2027
       ========================= */

    if (
      url.pathname === "/coach/family/evaluation/reports" ||
      url.pathname.startsWith(
        "/coach/staff/evaluation/"
      )
    ) {
      res.setHeader("Cache-Control", "no-store");

      if (!EVALUATION_2027_ENABLED || !evaluationApi) {
        return json(res, 503, {
          ok: false,
          error: "Evaluaciones 2027 no disponibles."
        });
      }

      if (req.method !== "POST") {
        return json(res, 405, {
          ok: false,
          error: "Metodo no permitido."
        });
      }

      let body;

      try {
        body = await readEvaluationRequest(req);
      } catch (error) {
        const status =
          error instanceof EvaluationError
            ? error.status
            : 400;

        if (status === 413) {
          res.setHeader("Connection", "close");
        }

        return json(res, status, {
          ok: false,
          error: "Solicitud de evaluacion invalida."
        });
      }

      const route =
        url.pathname === "/coach/family/evaluation/reports"
          ? "family/reports"
          : url.pathname.slice(
              "/coach/staff/evaluation/".length
            );

      if (
        route === "family/reports" &&
        url.pathname !== "/coach/family/evaluation/reports"
      ) {
        return json(res, 404, {
          ok: false,
          error: "Operacion no disponible."
        });
      }

      const result = await evaluationApi.handle(
        route,
        body
      );

      return json(
        res,
        result.status,
        result.payload
      );
    }

    if (req.method === "POST" && url.pathname === "/coach/access/validate-pin") {
      const body = await readJsonBody(req);
      const result = await validateMyBookFamilyPin(body.pin || body.code);

      return json(res, 200, result);
    }

    if (req.method === "GET" && url.pathname === "/coach/progress/summary") {
      if (COACH_PROGRESS_KEY) {
        const providedKey =
          url.searchParams.get("key") || req.headers["x-coach-progress-key"];

        if (providedKey !== COACH_PROGRESS_KEY) {
          return json(res, 403, {
            ok: false,
            error: "FORBIDDEN",
          });
        }
      }

      const result = await getCoachProgressSummary();

      return json(res, result.ok ? 200 : 500, result);
    }

    /* =========================
       REPORT CARDS / BOLETINES
       ========================= */

    // BEGIN LEGACY REPORT RETIREMENT

    if (
      url.pathname === "/report-card" ||
      url.pathname.startsWith("/report-card/")
    ) {
      res.setHeader("Cache-Control", "no-store");

      return json(res, 410, {
        ok: false,
        code: "LEGACY_ENDPOINT_RETIRED",
        error: "Este acceso a boletines ya no esta disponible."
      });
    }

    // END LEGACY REPORT RETIREMENT

    /* =========================
       PLATAFORMA MTBP ENDPOINTS
       ========================= */

    if (url.pathname.startsWith("/moodle/")) {
      if (EVAL_API_KEY) {
        const apiKey = req.headers["x-api-key"];
        if (apiKey !== EVAL_API_KEY) {
          return json(res, 401, {
            ok: false,
            error: "Unauthorized (x-api-key)",
          });
        }
      }

      if (req.method === "GET" && url.pathname === "/moodle/health") {
        return json(res, 200, {
          ok: true,
          service: "moodle-bridge",
          database: pool ? "postgres" : "memory",
        });
      }

      if (req.method === "GET" && url.pathname === "/moodle/assign-id") {
        const courseId = url.searchParams.get("courseId");
        const name = url.searchParams.get("name");

        if (!courseId || !name) {
          return json(res, 400, {
            ok: false,
            error: "Faltan courseId o name",
          });
        }

        const target = normalizeName(name);

        const data = await moodleCall("mod_assign_get_assignments", {
          "courseids[0]": courseId,
        });

        const course = (data?.courses || []).find(
          (c) => String(c.id) === String(courseId)
        );

        const assigns = course?.assignments || [];
        const found = assigns.find((a) => normalizeName(a.name) === target);

        if (!found) {
          return json(res, 404, {
            ok: false,
            error: "No encontré esa tarea en el curso",
            searched: name,
            courseId,
            available: assigns.map((a) => ({
              id: a.id,
              name: a.name,
            })),
          });
        }

        return json(res, 200, {
          ok: true,
          assignId: found.id,
          name: found.name,
        });
      }

      if (req.method === "POST" && url.pathname === "/moodle/grade") {
        const body = await readJsonBody(req);

        const assignId = body.assignId;
        const parentEmail = body.parentEmail;
        const grade = body.grade;
        const feedback = body.feedback || "";

        if (!assignId || !parentEmail || grade == null) {
          return json(res, 400, {
            ok: false,
            error: "Faltan assignId, parentEmail o grade",
          });
        }

        const users = await moodleCall("core_user_get_users_by_field", {
          field: "email",
          "values[0]": parentEmail,
        });

        if (!Array.isArray(users) || users.length === 0) {
          return json(res, 404, {
            ok: false,
            error: "No existe ese email en Plataforma MTBP",
            parentEmail,
          });
        }

        const userId = users[0].id;

        const result = await moodleCall("mod_assign_save_grade", {
          assignmentid: assignId,
          userid: userId,
          grade: grade,
          attemptnumber: -1,
          addattempt: 0,
          workflowstate: "graded",
          applytoall: 0,
          sendstudentnotifications: 0,
          "plugindata[assignfeedbackcomments_editor][text]": feedback,
          "plugindata[assignfeedbackcomments_editor][format]": 0,
        });

        return json(res, 200, {
          ok: true,
          result,
          assignId,
          userId,
        });
      }

      return json(res, 404, {
        ok: false,
        error: "Not found",
      });
    }

    res.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8",
      ...corsHeaders(),
    });
    res.end("OK");
  } catch (e) {
    console.error("HTTP ERROR:", e);
    return json(res, 500, {
      ok: false,
      error: e.message,
    });
  }
});

/* =========================
   GEMINI LIVE (WS)
   ========================= */

const wss = new WebSocketServer({ server });

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: { apiVersion: "v1beta" },
});

/**
 * MAPA DE SCOPES POR PIN
 * Hoy piloto: PIN_DOCENTE => CO / J1
 */
function scopeForPin(pin) {
  if (pin === String(process.env.PIN_DOCENTE || "")) {
    return {
      countryId: "CO",
      gardenId: "J1",
      allowedGrades: ["GRUPO_A", "GRUPO_B", "GRUPO_C", "GRUPO_D", "GRUPO_E"],
    };
  }

  return null;
}

/* =========================
   START SERVER
   ========================= */

await initReportCardsTable();
await initCoachAccessLogsTable();
try { cardMetricsReady = await initCardMetrics(pool); } catch { console.error("Card metrics storage unavailable"); }

if (EVALUATION_2027_ENABLED) {
  try {
    const participationClient =
      createMyBookParticipationClient({
        baseUrl:
          process.env.MY_BOOK_EVALUATION_BASE_URL ||
          "https://my-team-book-production.up.railway.app"
      });

    await initEvaluations2027Table(pool);

    let notifyPublishedReport = null;
    const reportSecret = process.env.TIZAPP_REPORT_EMAIL_SECRET?.trim();
    if (process.env.EVALUATION_REPORT_EMAIL_ENABLED === "true" && reportSecret && reportSecret.length >= 32) {
      try {
        await initReportEmailTable(pool);
        notifyPublishedReport = createReportEmailDelivery({
          pool, secret: reportSecret,
          callCore: (operation, body) => callCoachProgressCore(operation, body, "evaluation"),
        });
      } catch {
        console.error("Report email unavailable");
      }
    }
    evaluationApi = createEvaluationHttpService({
      notifyPublishedReport,
      pool,

      callCore: (operation, body) =>
        callCoachProgressCore(
          operation,
          body,
          "evaluation"
        ),

      getParticipation:
        participationClient.getParticipation
    });

    console.log("Evaluations 2027 ready");

  } catch {
    evaluationApi = null;

    console.error(
      "Evaluations 2027 unavailable"
    );
  }
}

server.listen(PORT, () => {
  console.log(`backend ready on port ${PORT}`);
});

wss.on("connection", (ws) => {
  console.log("🟢 CLIENTE CONECTADO");

  let session = null;
  let ready = false;
  let topic = "Frases de la semana";
  let items = fallbackItemsForTopic(topic);
  let studentName = "";

  let transcriptBuffer = "";
  let pendingCloseAfterTurn = false;
  let closeTriggered = false;
  let keepAliveInterval = null;
  let closeFallbackTimer = null;
  let googleClosed = false;
  let initialInstructionSent = false;

  function triggerSessionEnd() {
    if (closeTriggered) return;

    closeTriggered = true;
    pendingCloseAfterTurn = false;

    if (closeFallbackTimer) {
      clearTimeout(closeFallbackTimer);
      closeFallbackTimer = null;
    }

    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ type: "sessionEnded" }));
    }

    setTimeout(() => {
      try {
        if (ws.readyState === ws.OPEN) {
          ws.close(1000, "training completed");
        }
      } catch {}
    }, 900);
  }

  function sendInitialInstructionIfReady() {
    if (initialInstructionSent) return;
    if (!ready || !session) return;

    initialInstructionSent = true;

    session.sendRealtimeInput({
      text: studentName
        ? `Saluda en español a ${studentName} por su nombre, preséntate como la Coach de My Team y empieza a practicar la lista oficial, un ítem por vez, dando feedback en español. NO preguntes su nombre porque ya lo conoces.`
        : "Saluda en español, preséntate como la Coach de My Team, pregunta el nombre del estudiante y espera su respuesta, luego empieza a practicar la lista oficial, un ítem por vez, dando feedback en español.",
    });
  }

  let studentPractice = null;
  let practiceStarted = false;
  let visualPilot = false;

  function startGeminiSession(practice = null) {
    ready = false;
    transcriptBuffer = "";
    pendingCloseAfterTurn = false;
    closeTriggered = false;

    if (closeFallbackTimer) {
      clearTimeout(closeFallbackTimer);
      closeFallbackTimer = null;
    }
    googleClosed = false;
    initialInstructionSent = false;

    ai.live
      .connect({
        model: "gemini-3.1-flash-live-preview",
        config: {
          responseModalities: [Modality.AUDIO],
          outputAudioTranscription: {},
          ...(practice ? {
            inputAudioTranscription: {},
          } : {}),
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: "Kore" },
            },
          },
          systemInstruction: {
            parts: [{ text: buildPrompt(topic, items, studentName) }],
          },
        },
        callbacks: {
          onmessage: (msg) => {
            try {
              if (msg.setupComplete) {
                ready = true;

                if (ws.readyState === ws.OPEN) {
                  ws.send(JSON.stringify({ type: "readyForUser" }));
                }

                sendInitialInstructionIfReady();
                return;
              }

              if (
                practice &&
                studentPractice === practice &&
                practice.receivedAudio &&
                ready
              ) {
                const spokenText =
                  msg.serverContent?.inputTranscription?.text;

                if (
                  typeof spokenText === "string" &&
                  /\p{L}/u.test(spokenText)
                ) {
                  if (practice.studentId) void recordStudentPractice(practice);
                  if (cardMetricsReady && practice.cardIdentity && practice.card) {
                    void recordCardPractice(pool, practice).then(result => {
                      if (result && studentPractice === practice && ws.readyState === ws.OPEN) {
                        ws.send(JSON.stringify({type:"cardPracticeRecorded", ...result}));
                      }
                    }).catch(() => console.error("Card practice tracking failed"));
                  }
                }
              }

              const transcriptChunk =
                msg.serverContent?.outputTranscription?.text ||
                msg.outputTranscription?.text;

              if (typeof transcriptChunk === "string" && transcriptChunk.trim()) {
                transcriptBuffer += " " + transcriptChunk.trim();

                if (detectFinalClosing(transcriptBuffer)) {
                  pendingCloseAfterTurn = true;

                  if (!closeFallbackTimer) {
                    closeFallbackTimer = setTimeout(() => {
                      if (pendingCloseAfterTurn && !closeTriggered) {
                        triggerSessionEnd();
                      }
                    }, 6500);
                  }
                }
              }

              const parts = msg.serverContent?.modelTurn?.parts;

              if (parts?.length) {
                for (const p of parts) {
                  if (p.inlineData?.data && ws.readyState === ws.OPEN) {
                    ws.send(
                      JSON.stringify({
                        type: "audio",
                        audio: p.inlineData.data,
                      })
                    );
                  }
                }
              }

              if (msg.serverContent?.turnComplete) {
                if (pendingCloseAfterTurn) {
                  triggerSessionEnd();
                  return;
                }

                const visualTranscript = visualPilot ? transcriptBuffer : "";
                transcriptBuffer = "";

                if (ws.readyState === ws.OPEN) {
                  ws.send(JSON.stringify({ type: "turnComplete" }));
                }
                // Original audio and turn signaling already completed.
                emitCatalogVisual(ws, visualPilot, topic, items, visualTranscript);
              }
            } catch (err) {
              console.error("❌ ERROR MENSAJE:", err);
            }
          },

          onclose: () => {
            googleClosed = true;

            if (pendingCloseAfterTurn && !closeTriggered) {
              triggerSessionEnd();
            }

            if (ws.readyState === ws.OPEN) {
              ws.close();
            }
          },

          onerror: (err) => {
            console.error("🔴 ERROR GEMINI:", err);

            if (ws.readyState === ws.OPEN) {
              ws.send(
                JSON.stringify({
                  type: "error",
                  message: "error gemini",
                })
              );
            }
          },
        },
      })
      .then((s) => {
        session = s;
        sendInitialInstructionIfReady();

        keepAliveInterval = setInterval(() => {
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ type: "ping" }));
          }
        }, 15000);
      })
      .catch((err) => {
        console.error("❌ ERROR INICIANDO:", err);

        if (ws.readyState === ws.OPEN) {
          ws.send(
            JSON.stringify({
              type: "error",
              message: "no se pudo iniciar gemini",
            })
          );
        }
      });
  }

  ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(raw.toString());

      if (msg.type === "checkTeacherPin") {
        const pin = String(msg.pin || "");
        const scope = scopeForPin(pin);
        const ok = !!scope;

        if (ws.readyState === ws.OPEN) {
          ws.send(
            JSON.stringify({
              type: "pinResult",
              ok,
              scope,
            })
          );
        }

        return;
      }

      if (msg.type === "startSession") {
        if (practiceStarted) return;
        if (isStaffPracticeTopic(msg.topic)) {
          const signingKey =
            process.env.TIZAPP_MODULE_LAUNCH_JWT_SECRET?.trim();

          if (!validateStaffPracticeToken(
            msg.staffPracticeToken,
            signingKey
          )) {
            if (ws.readyState === ws.OPEN) {
              ws.send(JSON.stringify({
                type: "staffPracticeDenied",
              }));
            }
            return;
          }
        }

        topic = msg.topic || "Frases de la semana";
        items =
          Array.isArray(msg.items) && msg.items.length > 0
            ? msg.items
            : fallbackItemsForTopic(topic);

        studentName = String(msg.studentName || "").trim();

        const practiceStudentId =
          !isStaffPracticeTopic(topic)
            ? validateStudentPracticeToken(
                msg.studentPracticeToken,
                process.env.TIZAPP_MODULE_LAUNCH_JWT_SECRET?.trim()
              )
            : null;

        const cardIdentity = msg.staffPracticeToken && msg.studentPracticeToken ? null : metricIdentity(jwt,
          msg.staffPracticeToken || msg.studentPracticeToken,
          process.env.TIZAPP_MODULE_LAUNCH_JWT_SECRET?.trim());
        const card = cardIdentity ? cardForMode(topic,cardIdentity) : null;
        visualPilot = catalogVisualAllowed({
          enabled: process.env.TIZAPP_COACH_VISUAL_PILOT,
          requested: msg.visualPilot,
          topic,
          authorized: Boolean(cardIdentity && (card || (topic !== "colors" && (!isStaffPracticeTopic(topic) || cardIdentity.kind === "staff")))),
        });
        practiceStarted = true;
        studentPractice = (practiceStudentId || card)
          ? {
              id: crypto.randomUUID(),
              studentId: practiceStudentId,
              cardIdentity,
              card,
              startedAt: new Date(),
              receivedAudio: false,
              recorded: false,
              writing: false,
            }
          : null;

        startGeminiSession(studentPractice);
        return;
      }

      if (msg.type === "audio") {
        if (!ready || !session) return;
        if (closeTriggered) return;

        session.sendRealtimeInput({
          audio: {
            data: msg.audio,
            mimeType: "audio/pcm;rate=16000",
          },
        });

        if (
          studentPractice &&
          typeof msg.audio === "string" &&
          msg.audio.length > 0
        ) {
          studentPractice.receivedAudio = true;
        }
      }
    } catch (err) {
      console.error("❌ ERROR CLIENT MESSAGE:", err);
    }
  });

  ws.on("close", () => {
    studentPractice = null;
    console.log("🔴 CLIENT CLOSED");

    if (keepAliveInterval) {
      clearInterval(keepAliveInterval);
    }

    if (closeFallbackTimer) {
      clearTimeout(closeFallbackTimer);
      closeFallbackTimer = null;
    }

    if (session && !googleClosed) {
      try {
        session.close();
      } catch {}
    }

    session = null;
    ready = false;
  });
});
