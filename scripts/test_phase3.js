/**
 * Phase 3 Standout Features test suite:
 * - Unit tests for utils/qrHelpers.js (HMAC signing, tamper detection, QR PNG/DataURL generation)
 * - Integration tests for local vendor assets (/vendor/chart.umd.min.js, /vendor/jsQR.js),
 *   QR-embedded Hall Ticket PDF, Student QR Pass endpoint, QR Check-In verification & RBAC,
 *   and Admin Analytics endpoint.
 */
const http = require('http');
const assert = require('assert');
const app = require('../app');
const db = require('../database/db');
const {
    createQrToken,
    verifyQrToken,
    generateQrBuffer,
    generateQrDataUrl
} = require('../utils/qrHelpers');

function makeClient(baseUrl) {
    let cookie = '';
    return async function req(method, urlPath, body = null) {
        const headers = {};
        if (cookie) headers.Cookie = cookie;
        let payload;
        if (body !== null) {
            headers['Content-Type'] = 'application/json';
            payload = JSON.stringify(body);
        }
        const res = await fetch(baseUrl + urlPath, { method, headers, body: payload, redirect: 'manual' });
        const setCookie = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
        if (setCookie.length) cookie = setCookie.map((c) => c.split(';')[0]).join('; ');
        const ct = res.headers.get('content-type') || '';
        let data;
        if (ct.includes('application/json')) data = await res.json();
        else if (ct.includes('application/pdf')) data = Buffer.from(await res.arrayBuffer());
        else data = await res.text();
        return { status: res.status, data };
    };
}

async function runUnitTests() {
    const token = createQrToken(42, '24r21a0501');
    assert.ok(token.startsWith('EHMS1.42.24R21A0501.'), 'Token format check');

    const ok = verifyQrToken(token);
    assert.strictEqual(ok.valid, true);
    assert.strictEqual(ok.studentId, 42);
    assert.strictEqual(ok.rollNo, '24R21A0501');

    // Tampered token must fail
    const tampered = token.slice(0, -1) + (token.endsWith('a') ? 'b' : 'a');
    assert.strictEqual(verifyQrToken(tampered).valid, false, 'Tampered signature must fail');
    assert.strictEqual(verifyQrToken('EHMS1.43.24R21A0501.' + token.split('.')[3]).valid, false, 'Modified student ID must fail');

    const buf = await generateQrBuffer(token);
    assert.ok(Buffer.isBuffer(buf) && buf.slice(0, 4).toString('hex') === '89504e47', 'QR buffer must be valid PNG');

    const url = await generateQrDataUrl(token);
    assert.ok(url.startsWith('data:image/png;base64,'), 'QR DataURL must be PNG base64');

    console.log('Phase 3 unit tests PASSED (HMAC signing, tamper detection, PNG/DataURL generation).');
}

async function runIntegrationTests() {
    await new Promise((r) => setTimeout(r, 300));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const anon = makeClient(baseUrl);
    const admin = makeClient(baseUrl);
    const student = makeClient(baseUrl);

    const tag = `P3_${Date.now()}`;
    const created = { exams: [], halls: [], students: [] };

    try {
        // 1. Local vendor scripts served cleanly
        const chartJs = await anon('GET', '/vendor/chart.umd.min.js');
        assert.strictEqual(chartJs.status, 200);
        assert.ok(chartJs.data.length > 50000, 'Chart.js bundle must be served');

        const jsQr = await anon('GET', '/vendor/jsQR.js');
        assert.strictEqual(jsQr.status, 200);
        assert.ok(jsQr.data.includes('jsQR'), 'jsQR bundle must be served');

        // 2. Admin login & seed test exam, hall, student, result, seating
        const adminLogin = await admin('POST', '/api/auth/login', {
            role: 'admin', username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'admin'
        });
        assert.strictEqual(adminLogin.status, 200);

        const ex = await admin('POST', '/api/exams', {
            subject_code: `${tag}_CS`, subject_name: 'Cloud Computing', exam_date: '2027-04-15',
            start_time: '09:30', end_time: '12:30', target_departments: 'QRTEST'
        });
        assert.strictEqual(ex.status, 201);
        created.exams.push(ex.data.id);

        const hl = await admin('POST', '/api/halls', { hall_name: `${tag}_HALL`, capacity: 10, rows: 2, cols: 5 });
        assert.strictEqual(hl.status, 201);
        created.halls.push(hl.data.id);

        const st = await admin('POST', '/api/students', { roll_no: `${tag}_01`, name: 'QR Test Student', department: 'QRTEST', section: 'A', email: '' });
        assert.strictEqual(st.status, 201);
        created.students.push(st.data.id);

        const gen = await admin('POST', '/api/generate-seating', { exam_id: ex.data.id, mode: 'alternate_branch', hall_ids: [hl.data.id] });
        assert.strictEqual(gen.status, 200);

        await admin('POST', '/api/results', { student_id: st.data.id, exam_id: ex.data.id, marks: 86 });

        // 3. Student logs in, fetches QR pass & Hall Ticket PDF (embedded QR), blocked from admin QR checkin & analytics
        const stLogin = await student('POST', '/api/auth/login', { role: 'student', username: `${tag}_01`, password: `${tag}_01` });
        assert.strictEqual(stLogin.status, 200);

        const qrPass = await student('GET', '/api/student/qr');
        assert.strictEqual(qrPass.status, 200);
        assert.ok(qrPass.data.token.startsWith(`EHMS1.${st.data.id}.`), 'Student QR pass token must match student');
        assert.ok(qrPass.data.qr_data_url.startsWith('data:image/png;base64,'));

        const htPdf = await student('GET', '/api/export-hall-ticket');
        assert.strictEqual(htPdf.status, 200);
        assert.strictEqual(htPdf.data.toString('utf8', 0, 4), '%PDF', 'Hall ticket with embedded QR must be valid PDF');

        assert.strictEqual((await student('POST', '/api/attendance/qr-checkin', { token: qrPass.data.token })).status, 403);
        assert.strictEqual((await student('GET', '/api/analytics')).status, 403);

        // 4. Tampered token rejected, valid token verifies & marks Present, manual Roll No fallback works
        const badQr = await admin('POST', '/api/attendance/qr-checkin', {
            token: qrPass.data.token.slice(0, -2) + '00',
            exam_id: ex.data.id
        });
        assert.strictEqual(badQr.status, 400, 'Tampered QR token must be rejected');

        const goodQr = await admin('POST', '/api/attendance/qr-checkin', {
            token: qrPass.data.token,
            exam_id: ex.data.id,
            action: 'present'
        });
        assert.strictEqual(goodQr.status, 200, JSON.stringify(goodQr.data));
        assert.strictEqual(goodQr.data.verified, true);
        assert.strictEqual(goodQr.data.verified_by, 'QR Signature');
        assert.strictEqual(goodQr.data.marked_status, 'Present');

        // Manual roll no fallback -> mark Absent
        const manualQr = await admin('POST', '/api/attendance/qr-checkin', {
            token: `${tag}_01`,
            exam_id: ex.data.id,
            action: 'absent'
        });
        assert.strictEqual(manualQr.status, 200);
        assert.strictEqual(manualQr.data.verified_by, 'Manual Roll No');
        assert.strictEqual(manualQr.data.marked_status, 'Absent');

        // 5. Analytics endpoint returns expected structure & counts
        const analytics = await admin('GET', '/api/analytics');
        assert.strictEqual(analytics.status, 200);
        assert.ok(analytics.data.summary.total_students >= 1);
        assert.ok(analytics.data.attendance_by_exam.some((e) => e.exam_id === ex.data.id && e.absent === 1));
        assert.ok(analytics.data.hall_utilization.some((h) => h.hall_id === hl.data.id && h.max_seated === 1 && h.utilization_pct === 10));
        assert.ok(analytics.data.grade_distribution.some((g) => g.grade === 'A+' && g.count >= 1));
        assert.ok(analytics.data.department_breakdown.some((d) => d.department === 'QRTEST' && d.student_count === 1));

        console.log('Phase 3 integration tests PASSED (vendor bundles, QR PDF/pass, signed QR check-in, tamper rejection, analytics).');
    } finally {
        for (const id of created.exams) {
            await db.runAsync('DELETE FROM duty_swaps WHERE assignment_id IN (SELECT id FROM assignments WHERE exam_id = ?)', [id]).catch(() => {});
            await db.runAsync('DELETE FROM seating WHERE exam_id = ?', [id]).catch(() => {});
            await db.runAsync('DELETE FROM assignments WHERE exam_id = ?', [id]).catch(() => {});
            await db.runAsync('DELETE FROM results WHERE exam_id = ?', [id]).catch(() => {});
            await db.runAsync('DELETE FROM exams WHERE id = ?', [id]).catch(() => {});
        }
        for (const id of created.halls) {
            await db.runAsync('DELETE FROM seating WHERE hall_id = ?', [id]).catch(() => {});
            await db.runAsync('DELETE FROM assignments WHERE hall_id = ?', [id]).catch(() => {});
            await db.runAsync('DELETE FROM halls WHERE id = ?', [id]).catch(() => {});
        }
        for (const id of created.students) {
            await db.runAsync('DELETE FROM seating WHERE student_id = ?', [id]).catch(() => {});
            await db.runAsync('DELETE FROM results WHERE student_id = ?', [id]).catch(() => {});
            await db.runAsync('DELETE FROM students WHERE id = ?', [id]).catch(() => {});
        }
        await new Promise((resolve) => server.close(resolve));
        db.close();
    }
}

(async () => {
    await runUnitTests();
    await runIntegrationTests();
    console.log('ALL PHASE 3 TESTS PASSED!');
})().catch((err) => {
    console.error('PHASE 3 TEST FAILED:', err);
    db.close();
    process.exit(1);
});
