import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const source = fs.readFileSync(
    new URL("./server.js", import.meta.url),
    "utf8"
);

const begin = "// BEGIN LEGACY REPORT RETIREMENT";
const end = "// END LEGACY REPORT RETIREMENT";

const start = source.indexOf(begin);
const finish = source.indexOf(end);

assert.ok(start >= 0 && finish > start);

const handler = new Function(
    "req",
    "res",
    "url",
    "json",
    source.slice(start, finish)
);

function run(method, pathname) {
    const headers = {};

    const result = handler(
        { method },
        {
            setHeader(name, value) {
                headers[name] = value;
            }
        },
        { pathname },
        (res, status, payload) => ({
            status,
            payload,
            headers
        })
    );

    return result;
}

test("Retire legacy report reading", () => {
    const result = run("GET", "/report-card/test-report");

    assert.equal(result.status, 410);
    assert.equal(result.payload.ok, false);
    assert.equal(result.payload.report, undefined);
});

test("Retire legacy report writing", () => {
    const result = run("POST", "/report-card");

    assert.equal(result.status, 410);
    assert.equal(
        result.payload.code,
        "LEGACY_ENDPOINT_RETIRED"
    );
});

test("Retire legacy report root", () => {
    assert.equal(
        run("GET", "/report-card").status,
        410
    );
});

test("Prevent caching of retired reports", () => {
    const result = run("GET", "/report-card/test");

    assert.equal(
        result.headers["Cache-Control"],
        "no-store"
    );
});

test("Preserve unrelated Coach endpoints", () => {
    for (const route of [
        "/coach/staff/progress/data",
        "/coach/staff/evaluation/draft/save",
        "/tizapp/sso",
        "/coach/access/validate-pin"
    ]) {
        assert.equal(
            run("POST", route),
            undefined
        );
    }
});
