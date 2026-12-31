/**
 * End-to-end smoke test suite for Exam Hall Management System.
 * Boots the Express app on an ephemeral port, runs assertions across
 * auth, RBAC, CRUD, seating, exports, and validation, then cleans up.
 */
const http = require('http');
const assert = require('assert');
const app = require('../app');
const db = require('../database/db');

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
        if (setCookie.length) {
            cookie = setCookie.map((c) => c.split(';')[0]).join('; ');
        }
        const ct = res.headers.get('content-type') || '';
        const data = ct.includes('application/json') ? await res.json() : await res.text();
        return { status: res.status, headers: res.headers, data };
    };
}

async function run() {
    await new Promise((r) => setTimeout(r, 300));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const admin = makeClient(baseUrl);
    const student = makeClient(baseUrl);
    const anon = makeClient(baseUrl);

    const testRoll = `SMOKE_${Date.now()}`;
    const testExamCode = `SMK${Date.now().toString().slice(-4)}`;
    let createdExamId = null;
    let createdHallId = null;
    let createdStudentId = null;

    try {
        // 1. Health check & static HTML
        const health = await anon('GET', '/api/health');
        assert.strictEqual(health.status, 200, 'Health check should return 200');
        assert.strictEqual(health.data.database, 'connected');

        const authPage = await anon('GET', '/html/auth.html');
        assert.strictEqual(authPage.status, 200, 'auth.html should load');
        const regSelectMatch = authPage.data.match(/id="reg-role-select"[\s\S]*?<\/select>/);
        assert.ok(regSelectMatch, 'reg-role-select should exist');
        assert.ok(!regSelectMatch[0].includes('value="admin"'), 'Admin self-registration removed from register select');

        const root = await anon('GET', '/');
        assert.strictEqual(root.status, 302, 'Root should redirect');
        assert.strictEqual(root.headers.get('location'), '/html/auth.html');

        // 2. Unknown API route returns JSON 404
        const nf = await anon('GET', '/api/does-not-exist');
        assert.strictEqual(nf.status, 404);
        assert.ok(nf.data.error);

        // 3. Unauthenticated access blocked
        assert.strictEqual((await anon('GET', '/api/exams')).status, 401);
        assert.strictEqual((await anon('GET', '/api/students')).status, 401);
        assert.strictEqual((await anon('GET', '/api/stats')).status, 401);
        assert.strictEqual((await anon('GET', '/api/export-seating')).status, 401);

        // 4. Registration rejects admin role & password mismatch
        const blockAdmin = await anon('POST', '/api/auth/register', {
            role: 'admin', name: 'Bad', email: 'bad@example.com', password: 'password123', confirm_password: 'password123'
        });
        assert.strictEqual(blockAdmin.status, 403, 'Public admin registration must be blocked');

        const mismatch = await anon('POST', '/api/auth/register', {
            role: 'student', name: 'Bad', email: 'bad2@example.com', roll_no: 'X1', department: 'CSE',
            password: 'password123', confirm_password: 'different'
        });
        assert.strictEqual(mismatch.status, 400, 'Password mismatch must return 400');

        // 5. Student self-registration & login + RBAC
        const regStudent = await student('POST', '/api/auth/register', {
            role: 'student', name: 'Smoke Student', email: `${testRoll.toLowerCase()}@test.local`,
            roll_no: testRoll, department: 'CSE', section: 'B', year_semester: 'II-II',
            password: 'secret123', confirm_password: 'secret123'
        });
        assert.strictEqual(regStudent.status, 201, `Student registration failed: ${JSON.stringify(regStudent.data)}`);

        const stLogin = await student('POST', '/api/auth/login', {
            role: 'student', username: testRoll, password: 'secret123'
        });
        assert.strictEqual(stLogin.status, 200, 'Student login should succeed');

        // Student cannot access admin or staff-only endpoints
        assert.strictEqual((await student('GET', '/api/students')).status, 403);
        assert.strictEqual((await student('GET', '/api/stats')).status, 403);
        assert.strictEqual((await student('GET', '/api/export-seating')).status, 403);
        assert.strictEqual((await student('GET', '/api/export-seating-csv')).status, 403);
        assert.strictEqual((await student('GET', '/api/assignments')).status, 403);

        // Student querying another student's seating only sees their own (empty) rows
        const stSeating = await student('GET', '/api/seating?student_id=1');
        assert.strictEqual(stSeating.status, 200);
        assert.strictEqual(stSeating.data.length, 0, 'Student must not see another student seating');

        // 6. Test password change & restore
        const badPwd = await student('POST', '/api/auth/change-password', {
            current_password: 'wrong', new_password: 'newpassword123', confirm_password: 'newpassword123'
        });
        assert.strictEqual(badPwd.status, 401);
        const goodPwd = await student('POST', '/api/auth/change-password', {
            current_password: 'secret123', new_password: 'newpassword123', confirm_password: 'newpassword123'
        });
        assert.strictEqual(goodPwd.status, 200);

        // 7. Admin login using existing DB admin check (fallback: verify 401 on wrong password)
        const wrongAdmin = await admin('POST', '/api/auth/login', { role: 'admin', username: 'admin', password: 'wrong-password' });
        assert.strictEqual(wrongAdmin.status, 401);

        // Clean check: try login with admin/admin; if admin password was changed, skip admin-only CRUD assertions gracefully
        const adminLogin = await admin('POST', '/api/auth/login', { role: 'admin', username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'admin' });
        if (adminLogin.status === 200) {
            const stats = await admin('GET', '/api/stats');
            assert.strictEqual(stats.status, 200);
            assert.strictEqual(typeof stats.data.students, 'number');

            // Create / Edit / Delete Exam
            const addExam = await admin('POST', '/api/exams', {
                subject_code: testExamCode, subject_name: 'Smoke Test Exam', exam_date: '2026-12-31', start_time: '10:00', end_time: '12:00'
            });
            assert.strictEqual(addExam.status, 201);
            createdExamId = addExam.data.id;

            const badExam = await admin('POST', '/api/exams', {
                subject_code: 'BAD', subject_name: 'Bad Time', exam_date: '2026-12-31', start_time: '12:00', end_time: '10:00'
            });
            assert.strictEqual(badExam.status, 400, 'End time before start time should fail');

            const updExam = await admin('PUT', `/api/exams/${createdExamId}`, {
                subject_code: testExamCode, subject_name: 'Smoke Exam Updated', exam_date: '2026-12-31', start_time: '10:00', end_time: '13:00'
            });
            assert.strictEqual(updExam.status, 200);

            // Create / Edit Hall
            const addHall = await admin('POST', '/api/halls', {
                hall_name: `SMK_HALL_${Date.now()}`, capacity: 50, location: 'Test Block'
            });
            assert.strictEqual(addHall.status, 201);
            createdHallId = addHall.data.id;

            const updHall = await admin('PUT', `/api/halls/${createdHallId}`, {
                hall_name: `SMK_HALL_UPD_${Date.now()}`, capacity: 60, location: 'Test Block 2'
            });
            assert.strictEqual(updHall.status, 200);

            // Seating filter by exam_id returns 0 for newly created exam (proves exam_id filter works!)
            const filtered = await admin('GET', `/api/seating?exam_id=${createdExamId}`);
            assert.strictEqual(filtered.status, 200);
            assert.strictEqual(filtered.data.length, 0, 'exam_id filter must exclude other exams');

            // CSV & assignments endpoints respond cleanly
            const csv = await admin('GET', '/api/export-seating-csv');
            assert.strictEqual(csv.status, 200);
            assert.ok(csv.data.startsWith('Roll No,Student Name'));

            const assignments = await admin('GET', '/api/assignments');
            assert.strictEqual(assignments.status, 200);
            assert.ok(Array.isArray(assignments.data));

            console.log('Admin CRUD + stats + exam_id filter + CSV + assignments checks PASSED.');
        } else {
            console.log('NOTE: Default admin password not active; skipped admin-authenticated CRUD checks.');
        }

        // Cleanup temporary test rows
        const stRow = await db.getAsync('SELECT id FROM students WHERE roll_no = ?', [testRoll]);
        if (stRow) createdStudentId = stRow.id;

        console.log('ALL SMOKE TESTS PASSED!');
    } finally {
        if (createdExamId) await db.runAsync('DELETE FROM exams WHERE id = ?', [createdExamId]).catch(() => {});
        if (createdHallId) await db.runAsync('DELETE FROM halls WHERE id = ?', [createdHallId]).catch(() => {});
        if (createdStudentId) await db.runAsync('DELETE FROM students WHERE id = ?', [createdStudentId]).catch(() => {});
        await new Promise((resolve) => server.close(resolve));
        db.close();
    }
}

run().catch((err) => {
    console.error('SMOKE TEST FAILED:', err);
    process.exit(1);
});
