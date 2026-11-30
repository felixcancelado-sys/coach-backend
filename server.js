import http from "http";
import crypto from "crypto";
import { WebSocketServer } from "ws";
import { GoogleGenAI, Modality } from "@google/genai";
import pg from "pg";
import jwt from "jsonwebtoken";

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
    /^Y1 (Verbos|Instrucciones)/i.test(topic.trim());
}

function createStaffPracticeToken(payload, signingKey) {
  return jwt.sign(
    {
      purpose: "staff-practice",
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

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders());
      return res.end();
    }

    const url = new URL(req.url || "/", "http://localhost");

    /* =========================
       TIZAPP SSO / MY COACH
       ========================= */

    if (req.method === "POST" && url.pathname === "/tizapp/sso") {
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

        return json(res, 200, {
          ok: true,
          student: {
            id: payload.studentId,
            firstName: payload.firstName || "",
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

    if (req.method === "GET" && url.pathname.startsWith("/report-card/")) {
      const reportId = decodeURIComponent(
        url.pathname.replace("/report-card/", "")
      );

      if (!reportId) {
        return json(res, 400, {
          ok: false,
          error: "Falta reportId",
        });
      }

      const report = await getReportCard(reportId);

      if (!report) {
        return json(res, 404, {
          ok: false,
          error: "Boletín no encontrado",
          reportId,
        });
      }

      return json(res, 200, {
        ok: true,
        report,
      });
    }

    if (req.method === "POST" && url.pathname === "/report-card") {
      const body = await readJsonBody(req);

      const reportId = body.reportId;
      const report = body.report;

      if (!reportId || !report) {
        return json(res, 400, {
          ok: false,
          error: "Faltan reportId o report",
        });
      }

      const savedReport = await saveReportCard(reportId, report);

      return json(res, 200, {
        ok: true,
        reportId,
        report: savedReport,
        storage: pool ? "postgres" : "memory",
      });
    }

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

  function startGeminiSession() {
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

                transcriptBuffer = "";

                if (ws.readyState === ws.OPEN) {
                  ws.send(JSON.stringify({ type: "turnComplete" }));
                }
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

        startGeminiSession();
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
      }
    } catch (err) {
      console.error("❌ ERROR CLIENT MESSAGE:", err);
    }
  });

  ws.on("close", () => {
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

