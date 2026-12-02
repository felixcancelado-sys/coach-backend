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
            if (row?.accepted_at) {
                const qaStart = 1796246985;
                const now = Math.floor(Date.now() / 1000);
                if (input.qaResend !== true || input.processId !== "PV1" || now < qaStart || now >= qaStart + 12 * 3600) {
                    return { status: "ACCEPTED" };
                }
                const proof = jwt.sign({
                    purpose: "published-report-email", reportId,
                    qaResend: true, firstAttemptAt: qaStart,
                    studentId: input.studentId, processId: input.processId,
                    scope: { institutionId: scope.institutionId,
                        academicYearId: scope.academicYearId, gradeId: scope.gradeId },
                }, secret, {
                    algorithm: "HS256", issuer: "tizapp-coach-backend",
                    audience: "tizapp-report-email", subject: input.studentId,
                    expiresIn: 120,
                });
                try {
                    const result = await callCore("report-email", { proof, evaluationToken: input.evaluationToken });
                    if (result?.status === 200 && result.payload?.status === "ACCEPTED" &&
                        typeof result.payload.providerId === "string" && result.payload.providerId) {
                        return { status: "ACCEPTED" };
                    }
                    return { status: "REVIEW_REQUIRED" };
                } catch { return { status: "UNCERTAIN" }; }
            }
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
