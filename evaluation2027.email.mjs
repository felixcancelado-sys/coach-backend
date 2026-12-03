import jwt from "jsonwebtoken";

export async function initReportEmailTable(pool) {
    if (!pool) throw new Error("Database required");
    await pool.query(`
        CREATE TABLE IF NOT EXISTS evaluation_report_emails (
            evaluation_id UUID PRIMARY KEY REFERENCES evaluations_2027(id),
            first_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            last_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            attempt_count INTEGER NOT NULL DEFAULT 1,
            state TEXT NOT NULL DEFAULT 'UNCERTAIN',
            provider_id TEXT,
            accepted_at TIMESTAMPTZ
        )
    `);
    await pool.query(`
        ALTER TABLE evaluation_report_emails
            ADD COLUMN IF NOT EXISTS resend_sequence INTEGER NOT NULL DEFAULT 0,
            ADD COLUMN IF NOT EXISTS resend_started_at TIMESTAMPTZ,
            ADD COLUMN IF NOT EXISTS resend_last_attempt_at TIMESTAMPTZ,
            ADD COLUMN IF NOT EXISTS resend_state TEXT,
            ADD COLUMN IF NOT EXISTS resend_provider_id TEXT
    `);
}

export function createReportEmailDelivery({ pool, callCore, secret }) {
    if (!pool || typeof secret !== "string" || secret.length < 32) {
        throw new Error("Report email unavailable");
    }
    return async function notifyPublishedReport(input) {
        // The caller MUST authenticate the evaluator and student first.
        const scope = input.scope;
        const found = await pool.query(`
            SELECT id FROM evaluations_2027
            WHERE institution_id = $1 AND academic_year_id = $2
              AND grade_id = $3 AND student_id = $4 AND process_id = $5
              AND academic_year = 2027 AND status = 'PUBLISHED'
              AND published_report IS NOT NULL AND published_at IS NOT NULL
        `, [scope.institutionId, scope.academicYearId, scope.gradeId,
            input.studentId, input.processId]);
        if (found.rows.length !== 1) return { status: "NOT_PUBLISHED" };
        const reportId = found.rows[0].id;
        if (input.emailAction === "status") return readDeliveryStatus(pool, reportId);
        if (input.emailAction === "resend") return resendPublishedReport({ pool, callCore, secret, input, reportId });
        // Atomic claim: only one attempt at a time. Never retry beyond
        // the provider's 24-hour idempotency retention period.
        const claim = await pool.query(`
            INSERT INTO evaluation_report_emails (evaluation_id)
            VALUES ($1)
            ON CONFLICT (evaluation_id) DO UPDATE
            SET last_attempt_at = NOW(),
                attempt_count = evaluation_report_emails.attempt_count + 1,
                state = 'UNCERTAIN'
            WHERE evaluation_report_emails.accepted_at IS NULL
              AND evaluation_report_emails.state <> 'REVIEW_REQUIRED'
              AND evaluation_report_emails.first_attempt_at > NOW() - INTERVAL '23 hours'
              AND evaluation_report_emails.last_attempt_at <= NOW() - INTERVAL '60 seconds'
            RETURNING evaluation_id, first_attempt_at
        `, [reportId]);
        if (!claim.rows.length) {
            const existing = await pool.query(`
                SELECT state, accepted_at,
                       first_attempt_at <= NOW() - INTERVAL '23 hours' AS too_old
                FROM evaluation_report_emails WHERE evaluation_id = $1
            `, [reportId]);
            const row = existing.rows[0];
            if (row?.accepted_at) return { status: "ACCEPTED" };
            if (row?.too_old || row?.state === "REVIEW_REQUIRED") {
                return { status: "REVIEW_REQUIRED" };
            }
            return { status: "RETRY_LATER" };
        }
        const firstAttemptAt = Math.floor(new Date(claim.rows[0].first_attempt_at).getTime() / 1000);
        if (!Number.isSafeInteger(firstAttemptAt) || firstAttemptAt <= 0) return { status: "UNCERTAIN" };
        const proof = jwt.sign({
            firstAttemptAt,
            purpose: "published-report-email", reportId,
            studentId: input.studentId, processId: input.processId,
            scope: { institutionId: scope.institutionId,
                academicYearId: scope.academicYearId, gradeId: scope.gradeId },
        }, secret, {
            algorithm: "HS256", issuer: "tizapp-coach-backend",
            audience: "tizapp-report-email", subject: input.studentId,
            expiresIn: 120,
        });
        let result;
        try {
            result = await callCore("report-email", {
                proof, evaluationToken: input.evaluationToken,
            });
        } catch {
            return { status: "UNCERTAIN" };
        }
        const payload = result?.payload;
        if (result?.status === 200 && payload?.status === "ACCEPTED" &&
            typeof payload.providerId === "string" && payload.providerId) {
            await pool.query(`
                UPDATE evaluation_report_emails
                SET state = 'ACCEPTED', provider_id = $2, accepted_at = NOW()
                WHERE evaluation_id = $1 AND accepted_at IS NULL
            `, [reportId, payload.providerId]);
            return { status: "ACCEPTED" };
        }
        const state = result?.status === 200 && payload?.status === "REVIEW_REQUIRED"
            ? "REVIEW_REQUIRED" : result?.status === 200 && payload?.status === "NOT_SENT"
                ? "NOT_SENT" : "UNCERTAIN";
        await pool.query(`
            UPDATE evaluation_report_emails SET state = $2
            WHERE evaluation_id = $1 AND accepted_at IS NULL
        `, [reportId, state]);
        return { status: state };
    };
}

async function readDeliveryStatus(pool, reportId) {
    const found = await pool.query(`
        SELECT accepted_at, state, resend_state,
               first_attempt_at <= NOW() - INTERVAL '23 hours' AS too_old,
               resend_started_at <= NOW() - INTERVAL '23 hours' AS resend_too_old
        FROM evaluation_report_emails WHERE evaluation_id = $1
    `, [reportId]);
    const row = found.rows[0];
    if (!row) return { status: "NOT_SENT" };
    if (row.accepted_at) {
        const resendStatus = row.resend_state === "ACCEPTED" ? "RESENT"
            : row.resend_state === "REVIEW_REQUIRED" || (row.resend_state && row.resend_too_old)
                ? "REVIEW_REQUIRED" : row.resend_state === "UNCERTAIN" ? "UNCERTAIN" : null;
        return { status: "ACCEPTED", resendStatus };
    }
    if (row.too_old || row.state === "REVIEW_REQUIRED") return { status: "REVIEW_REQUIRED" };
    return { status: row.state === "NOT_SENT" ? "NOT_SENT" : "UNCERTAIN" };
}

async function resendPublishedReport({ pool, callCore, secret, input, reportId }) {
    // Claim atomically. New deliberate resend after 5 minutes. An uncertain
    // attempt reuses its original key for at most 23 hours; never creates a
    // second provider delivery while the outcome is unknown.
    const claimed = await pool.query(`
        UPDATE evaluation_report_emails
        SET resend_sequence = CASE WHEN resend_state = 'UNCERTAIN' THEN resend_sequence ELSE resend_sequence + 1 END,
            resend_started_at = CASE WHEN resend_state = 'UNCERTAIN' THEN resend_started_at ELSE date_trunc('second', NOW()) END,
            resend_last_attempt_at = NOW(), resend_state = 'UNCERTAIN'
        WHERE evaluation_id = $1 AND accepted_at IS NOT NULL
          AND (
            (resend_started_at IS NULL AND accepted_at <= NOW() - INTERVAL '60 seconds')
            OR (resend_state = 'ACCEPTED' AND resend_last_attempt_at <= NOW() - INTERVAL '5 minutes')
            OR (resend_state = 'UNCERTAIN' AND resend_started_at > NOW() - INTERVAL '23 hours'
                AND resend_last_attempt_at <= NOW() - INTERVAL '60 seconds')
          )
        RETURNING resend_sequence, resend_started_at, resend_last_attempt_at::text AS attempt_marker
    `, [reportId]);
    if (!claimed.rows.length) {
        const current = await readDeliveryStatus(pool, reportId);
        if (current.status !== "ACCEPTED" || current.resendStatus === "REVIEW_REQUIRED") return current;
        return { status: "ACCEPTED", resendStatus: "RETRY_LATER" };
    }
    const row = claimed.rows[0];
    const resendId = row.resend_sequence;
    const firstAttemptAt = Math.floor(new Date(row.resend_started_at).getTime() / 1000);
    if (!Number.isSafeInteger(resendId) || resendId < 1 || !Number.isSafeInteger(firstAttemptAt) || firstAttemptAt <= 0) {
        return { status: "ACCEPTED", resendStatus: "REVIEW_REQUIRED" };
    }
    const scope = input.scope;
    const proof = jwt.sign({
        purpose: "published-report-resend", reportId, resendId, firstAttemptAt,
        studentId: input.studentId, processId: input.processId,
        scope: { institutionId: scope.institutionId, academicYearId: scope.academicYearId, gradeId: scope.gradeId },
    }, secret, {
        algorithm: "HS256", issuer: "tizapp-coach-backend", audience: "tizapp-report-email",
        subject: input.studentId, expiresIn: 120,
    });
    let result;
    try { result = await callCore("report-email", { proof, evaluationToken: input.evaluationToken }); }
    catch { return { status: "ACCEPTED", resendStatus: "UNCERTAIN" }; }
    const payload = result?.payload;
    const accepted = result?.status === 200 && payload?.status === "ACCEPTED" &&
        typeof payload.providerId === "string" && payload.providerId.length > 0;
    const state = accepted ? "ACCEPTED" : result?.status === 200 && payload?.status === "REVIEW_REQUIRED"
        ? "REVIEW_REQUIRED" : "UNCERTAIN";
    // Do not overwrite a newer concurrent attempt, or the original acceptance.
    const updated = await pool.query(`
        UPDATE evaluation_report_emails SET resend_state = $2, resend_provider_id = $3
        WHERE evaluation_id = $1 AND resend_sequence = $4 AND resend_last_attempt_at = $5::timestamptz
        RETURNING evaluation_id
    `, [reportId, state, accepted ? payload.providerId : null, resendId, row.attempt_marker]);
    if (!updated.rows.length) return readDeliveryStatus(pool, reportId);
    return { status: "ACCEPTED", resendStatus: accepted ? "RESENT" : state };
}
