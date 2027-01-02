/**
 * Phase 4 Production Polish, Security & Recovery test suite:
 * 1. Forgot Password & OTP Reset (non-disclosure, hashed OTP, attempt lockout, expiry, verify, reset, reuse block)
 * 2. SQLite Persistent Sessions (connect-sqlite3 storage, session ID regeneration on login, cross-restart persistence, logout destruction)
 * 3. Audit Logs (records across auth & CRUD, search/role/action filters, pagination, RBAC & immutability)
 * 4. Server-Side Pagination (page/limit/search/filters + backward-compatible unpaginated array responses)
 * 5. Dark Mode & Frontend Controls (CSS variables/rules, main.js theme toggle & localStorage, auth & dashboard UI bindings)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const bcrypt = require('bcrypt');
const sqlite3 = require('sqlite3').verbose();

const db = require('../database/db');
const app = require('../app');

const SESSIONS_DB_PATH = path.resolve(
    __dirname,
    '../database',
    process.env.SESSION_DB_FILE || 'sessions.db'
);

function openSessionsDb() {
    return new sqlite3.Database(SESSIONS_DB_PATH);
}

function dbGet(conn, sql, params = []) {
    return new Promise((resolve, reject) => {
        conn.get(sql, params, (err, row) => (err ? reject(err) : resolve(row)));
    });
}

function dbAll(conn, sql, params = []) {
    return new Promise((resolve, reject) => {
        conn.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
    });
}

function dbRun(conn, sql, params = []) {
    return new Promise((resolve, reject) => {
        conn.run(sql, params, function (err) {
            if (err) reject(err);
            else resolve(this);
        });
    });
}

function decodeSidFromCookieHeader(cookieHeader) {
    const match = /ehms\.sid=([^;]+)/.exec(cookieHeader || '');
    if (!match) return null;
    const raw = decodeURIComponent(match[1]);
    if (!raw.startsWith('s:')) return raw;
    const dotIdx = raw.indexOf('.', 2);
    return dotIdx > 2 ? raw.slice(2, dotIdx) : raw.slice(2);
}

function makeClient(getBaseUrl) {
    let cookie = '';
    const client = async function req(method, urlPath, body = null) {
        const headers = {};
        if (cookie) headers.Cookie = cookie;
        let payload;
        if (body !== null) {
            headers['Content-Type'] = 'application/json';
            payload = JSON.stringify(body);
        }
        const base = typeof getBaseUrl === 'function' ? getBaseUrl() : getBaseUrl;
        const res = await fetch(base + urlPath, { method, headers, body: payload, redirect: 'manual' });
        const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
        if (setCookies.length) {
            cookie = setCookies.map((c) => c.split(';')[0]).join('; ');
        }
        const ct = res.headers.get('content-type') || '';
        const data = ct.includes('application/json') ? await res.json() : await res.text();
        return { status: res.status, data, setCookies };
    };
    client.getCookie = () => cookie;
    client.setCookie = (c) => { cookie = c; };
    client.getSid = () => decodeSidFromCookieHeader(cookie);
    return client;
}

function runThemeAndUiChecks() {
    const cssPath = path.resolve(__dirname, '../public/css/style.css');
    const jsPath = path.resolve(__dirname, '../public/js/main.js');
    const authPath = path.resolve(__dirname, '../public/html/auth.html');
    const dashPath = path.resolve(__dirname, '../public/html/dashboard.html');

    const css = fs.readFileSync(cssPath, 'utf8');
    assert.ok(css.includes('[data-theme="dark"]'), 'CSS must include dark theme overrides');
    assert.ok(css.includes('.pagination-bar') && css.includes('.page-btn'), 'CSS must include pagination bar styles');
    assert.ok(css.includes('.student-main-grid') && css.includes('.invig-top-grid') && css.includes('.admin-quick-nav'), 'CSS must include portal layout grid classes');
    assert.ok(css.includes('.duty-badge-reported') && css.includes('.duty-badge-pending'), 'CSS must include duty check-in styles');
    assert.ok(css.includes('overflow-x: hidden'), 'CSS must guard against horizontal overflow');
    assert.strictEqual((css.match(/\{/g) || []).length, (css.match(/\}/g) || []).length, 'style.css braces must balance');
    for (const blueHex of ['#1e3a8a', '#3b82f6', '#2563eb', '#152c6b', '#eff6ff']) {
        assert.ok(!css.toLowerCase().includes(blueHex), `style.css should not contain blue color ${blueHex}`);
    }

    const mainJs = fs.readFileSync(jsPath, 'utf8');
    assert.ok(mainJs.includes('renderPagination'), 'main.js must export renderPagination');
    assert.ok(mainJs.includes('toggleTheme') && mainJs.includes('applyTheme'), 'main.js must include theme helpers');

    // Execute main.js in a lightweight VM to test theme persistence + toggle + pagination rendering
    const storage = new Map();
    const attrs = {};
    const toggleButtons = [{ textContent: '', title: '', attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } }];
    const renderedContainers = {};
    let themeEventFired = 0;

    const CustomEventCtor = function (name, opts) { return { name, detail: opts?.detail }; };
    const localStorageMock = {
        getItem: (k) => (storage.has(k) ? storage.get(k) : null),
        setItem: (k, v) => storage.set(k, String(v))
    };
    const sandbox = {
        CustomEvent: CustomEventCtor,
        window: {
            location: { pathname: '/html/dashboard.html', href: '' },
            matchMedia: () => ({ matches: false }),
            dispatchEvent: () => { themeEventFired += 1; },
            CustomEvent: CustomEventCtor
        },
        document: {
            documentElement: {
                setAttribute: (k, v) => { attrs[k] = v; },
                getAttribute: (k) => attrs[k] || 'light',
                removeAttribute: (k) => { delete attrs[k]; }
            },
            querySelectorAll: (sel) => (sel === '[data-theme-toggle]' ? toggleButtons : []),
            addEventListener: () => {},
            getElementById: (id) => {
                if (!renderedContainers[id]) renderedContainers[id] = { innerHTML: '' };
                return renderedContainers[id];
            },
            createElement: () => ({ className: '', style: {}, classList: { add() {}, remove() {} }, appendChild() {}, remove() {} }),
            body: { appendChild() {} }
        },
        localStorage: localStorageMock,
        fetch: async () => ({ status: 200, ok: true, json: async () => ({}) }),
        requestAnimationFrame: (fn) => fn(),
        setTimeout,
        console
    };
    sandbox.window._ehmsPaginationHandlers = {};
    vm.runInNewContext(mainJs, sandbox);

    assert.strictEqual(sandbox.isDarkMode(), false, 'Default mock theme should start light');
    sandbox.toggleTheme();
    assert.strictEqual(attrs['data-theme'], 'dark');
    assert.strictEqual(storage.get('ehms-theme'), 'dark');
    assert.strictEqual(sandbox.isDarkMode(), true);
    assert.ok(themeEventFired >= 1, 'Theme toggle must emit ehms-theme-change event');
    assert.ok(toggleButtons[0].textContent.includes('Light'), 'Toggle button label must reflect active dark mode');

    sandbox.renderPagination('pg-box', { page: 2, limit: 10, total: 35, totalPages: 4 }, () => {});
    assert.ok(renderedContainers['pg-box'].innerHTML.includes('11–20'), 'Pagination bar must render record range');
    assert.ok(renderedContainers['pg-box'].innerHTML.includes('35'), 'Pagination bar must render total count');

    sandbox.window._ehmsActiveUser = { role: 'student', id: 999 };
    const applied = sandbox.applyUserPreferences({
        theme_mode: 'dark',
        accent_color: 'violet',
        ui_density: 'compact',
        font_scale: 'large',
        reduced_motion: true,
        default_page_size: 20
    });
    assert.strictEqual(applied.accent_color, 'violet');
    assert.strictEqual(attrs['data-accent'], 'violet');
    assert.strictEqual(attrs['data-density'], 'compact');
    assert.strictEqual(attrs['data-font-scale'], 'large');
    assert.strictEqual(attrs['data-reduced-motion'], 'true');
    assert.ok(storage.get('ehms-prefs-student:999').includes('violet'));

    const authHtml = fs.readFileSync(authPath, 'utf8');
    assert.ok(authHtml.includes('forgot-request-form') && authHtml.includes('forgot-reset-form'), 'auth.html must have forgot-password flow');
    assert.ok(authHtml.includes('/api/auth/forgot-password') && authHtml.includes('/api/auth/verify-otp') && authHtml.includes('/api/auth/reset-password'));
    assert.ok(authHtml.includes('data-theme-toggle'), 'auth.html must have theme toggle');

    const dashHtml = fs.readFileSync(dashPath, 'utf8');
    assert.ok(dashHtml.includes('section-audit-logs') && dashHtml.includes('audit-logs-body'), 'dashboard.html must have audit logs section');
    assert.ok(dashHtml.includes('section-preferences') && dashHtml.includes('profile-settings-form'), 'dashboard.html must have per-user settings section');
    assert.ok(dashHtml.includes('student-main-grid') && dashHtml.includes('invig-top-grid') && dashHtml.includes('admin-quick-nav'), 'dashboard.html must use refactored responsive portal layouts');
    assert.ok(dashHtml.includes('st-stat-exams') && dashHtml.includes('st-stat-results'), 'dashboard.html must include student overview KPI strip');
    assert.ok(dashHtml.includes('stat-duty-checkins') && dashHtml.includes('admin-checkin-filter') && dashHtml.includes('reportForDuty'), 'dashboard.html must include live invigilator check-in UI');
    assert.ok(mainJs.includes('/api/preferences') && dashHtml.includes('savePreferencesForm') && dashHtml.includes('/api/profile'), 'UI must integrate preferences and profile APIs');
    assert.ok(dashHtml.includes('data-theme-toggle'), 'dashboard.html must have theme toggle');
    for (const [pageName, htmlSrc] of [['auth.html', authHtml], ['dashboard.html', dashHtml]]) {
        const declaredIds = new Set([...htmlSrc.matchAll(/\bid=["']([a-zA-Z0-9_-]+)["']/g)].map((m) => m[1]));
        const refIds = [...htmlSrc.matchAll(/getElementById\(["']([a-zA-Z0-9_-]+)["']\)/g)].map((m) => m[1]);
        const missingIds = [...new Set(refIds.filter((id) => !declaredIds.has(id)))];
        assert.deepStrictEqual(missingIds, [], `${pageName} has missing element IDs: ${missingIds.join(', ')}`);
    }
    for (const id of ['exams-pagination', 'students-pagination', 'invigilators-pagination', 'results-pagination', 'queries-pagination', 'notices-pagination', 'reports-pagination', 'invig-pagination', 'audit-pagination']) {
        assert.ok(dashHtml.includes(id), `dashboard.html missing pagination container: ${id}`);
    }

    console.log('Phase 4 UI/theme/pagination checks PASSED.');
}

async function runIntegrationTests() {
    await new Promise((r) => setTimeout(r, 350));

    let currentBaseUrl = '';
    const server1 = http.createServer(app);
    await new Promise((resolve) => server1.listen(0, '127.0.0.1', resolve));
    currentBaseUrl = `http://127.0.0.1:${server1.address().port}`;
    let server2 = null;
    let app2Ref = null;

    const sessDb = openSessionsDb();
    const admin = makeClient(() => currentBaseUrl);
    const anon = makeClient(() => currentBaseUrl);
    const student = makeClient(() => currentBaseUrl);
    const student2 = makeClient(() => currentBaseUrl);
    const invigClient = makeClient(() => currentBaseUrl);
    const secondAdmin = makeClient(() => currentBaseUrl);

    const ts = Date.now();
    const tag = `P4_${ts}`;
    const dept = `P4D${String(ts).slice(-4)}`;
    const maxAuditBefore = (await db.getAsync('SELECT COALESCE(MAX(id), 0) AS maxId FROM audit_logs')).maxId;
    const savedAdminPrefsRow = await db.getAsync("SELECT preferences_json FROM user_preferences WHERE role = 'admin' AND account_id = (SELECT id FROM users WHERE role = 'admin' ORDER BY id ASC LIMIT 1)");

    const created = {
        exams: [],
        halls: [],
        students: [],
        invigilators: [],
        notices: [],
        queries: [],
        results: [],
        sids: []
    };

    try {
        // --- 1. Persistent SQLite Session + Session Regeneration ---
        const login1 = await admin('POST', '/api/auth/login', {
            role: 'admin',
            username: 'admin',
            password: process.env.DEFAULT_ADMIN_PASSWORD || 'admin'
        });
        assert.strictEqual(login1.status, 200, 'Admin login must succeed');
        const sid1 = admin.getSid();
        assert.ok(sid1, 'Login must set ehms.sid cookie');
        created.sids.push(sid1);

        const rawCookieHeader = login1.setCookies.join('; ');
        assert.ok(/httponly/i.test(rawCookieHeader), 'Session cookie must set HttpOnly');
        assert.ok(/samesite=lax/i.test(rawCookieHeader), 'Session cookie must set SameSite=Lax');

        // Verify stored in SQLite sessions.db
        const storedRow1 = await dbGet(sessDb, 'SELECT sid, sess, expired FROM sessions WHERE sid = ?', [sid1]);
        assert.ok(storedRow1, 'Session must be persisted in SQLite sessions table');
        const parsedSess = JSON.parse(storedRow1.sess);
        assert.strictEqual(parsedSess.role, 'admin');

        // Re-login with existing cookie -> must regenerate session ID
        const login2 = await admin('POST', '/api/auth/login', {
            role: 'admin',
            username: 'admin',
            password: process.env.DEFAULT_ADMIN_PASSWORD || 'admin'
        });
        assert.strictEqual(login2.status, 200);
        const sid2 = admin.getSid();
        assert.ok(sid2 && sid2 !== sid1, 'Session ID must regenerate on login');
        created.sids.push(sid2);

        const storedRow2 = await dbGet(sessDb, 'SELECT sid FROM sessions WHERE sid = ?', [sid2]);
        assert.ok(storedRow2, 'Regenerated session ID must exist in sessions.db');

        // --- 2. Session Persistence Across Server Instance Restart ---
        const savedAdminCookie = admin.getCookie();
        await new Promise((resolve) => server1.close(resolve));

        // Load a fresh Express app instance wired to the same SQLite database & sessions.db
        delete require.cache[require.resolve('../app')];
        app2Ref = require('../app');
        server2 = http.createServer(app2Ref);
        await new Promise((resolve) => server2.listen(0, '127.0.0.1', resolve));
        currentBaseUrl = `http://127.0.0.1:${server2.address().port}`;

        secondAdmin.setCookie(savedAdminCookie);
        const restoredSess = await secondAdmin('GET', '/api/auth/session');
        assert.strictEqual(restoredSess.status, 200);
        assert.strictEqual(restoredSess.data.loggedIn, true, 'Session must survive server restart');
        assert.strictEqual(restoredSess.data.role, 'admin');

        // Keep admin pointed at the valid restarted session for remaining tests
        admin.setCookie(savedAdminCookie);

        // --- 3. Seed Test Entities (Students, Exams, Hall, Seating, Results, Queries, Notices) ---
        const resetStudentEmail = `${tag.toLowerCase()}@example.test`;
        for (let i = 1; i <= 5; i++) {
            const st = await admin('POST', '/api/students', {
                roll_no: `${tag}_R${i}`,
                name: `Phase4 Student ${i}`,
                department: dept,
                section: 'A',
                year_semester: 'IV',
                email: i === 1 ? resetStudentEmail : `${tag.toLowerCase()}_${i}@example.test`,
                password: 'InitialPass1!'
            });
            assert.strictEqual(st.status, 201, `Student ${i} create failed: ${JSON.stringify(st.data)}`);
            created.students.push(st.data.id);
        }

        for (let i = 1; i <= 3; i++) {
            const ex = await admin('POST', '/api/exams', {
                subject_code: `${tag}_SUB${i}`,
                subject_name: `Phase4 Subject ${i}`,
                exam_date: `2027-05-1${i}`,
                start_time: '09:30',
                end_time: '12:30',
                target_departments: dept
            });
            assert.strictEqual(ex.status, 201);
            created.exams.push(ex.data.id);
        }

        const hl = await admin('POST', '/api/halls', {
            hall_name: `${tag}_HALL`,
            capacity: 20,
            rows: 4,
            cols: 5,
            location: 'Phase 4 Wing'
        });
        assert.strictEqual(hl.status, 201);
        created.halls.push(hl.data.id);

        const inv = await admin('POST', '/api/invigilators', {
            username: `${tag}_INV`,
            name: `Phase4 Invigilator`,
            department: dept,
            email: `${tag.toLowerCase()}_inv@example.test`,
            contact: '9000000001',
            password: 'InvigPass1!'
        });
        assert.strictEqual(inv.status, 201);
        created.invigilators.push(inv.data.id);

        const gen = await admin('POST', '/api/generate-seating', {
            exam_id: created.exams[0],
            hall_ids: [created.halls[0]],
            seating_mode: 'sequential'
        });
        assert.strictEqual(gen.status, 200);

        // Update 1 exam & delete 1 extra temporary exam to verify update/delete audit trails
        const updEx = await admin('PUT', `/api/exams/${created.exams[2]}`, {
            subject_code: `${tag}_SUB3`,
            subject_name: `Phase4 Subject 3 Updated`,
            exam_date: '2027-05-13',
            start_time: '09:30',
            end_time: '12:30',
            target_departments: dept
        });
        assert.strictEqual(updEx.status, 200);

        // Update 1 attendance record for audit trail & summary verification
        const firstSeatRows = await admin('GET', `/api/seating?exam_id=${created.exams[0]}`);
        assert.strictEqual(firstSeatRows.status, 200);
        assert.strictEqual(firstSeatRows.data.length, 5, 'Unpaginated /api/seating must still return an array');
        const attRes = await admin('POST', '/api/update-attendance', {
            seating_id: firstSeatRows.data[0].seating_id,
            status: 'Present'
        });
        assert.strictEqual(attRes.status, 200);

        for (let i = 0; i < 3; i++) {
            const rs = await admin('POST', '/api/results', {
                student_id: created.students[i],
                exam_id: created.exams[0],
                marks: 75 + i * 8,
                grade: 'A'
            });
            assert.strictEqual(rs.status, 200);
        }

        for (let i = 1; i <= 3; i++) {
            const nt = await admin('POST', '/api/notices', {
                title: `${tag} Notice ${i}`,
                message: `Phase 4 announcement body ${i}`,
                audience: 'ALL',
                priority: i === 1 ? 'Urgent' : 'Normal'
            });
            assert.strictEqual(nt.status, 201);
            created.notices.push(nt.data.id);
        }

        // Log in as student 1 and submit 3 queries
        const stLogin = await student('POST', '/api/auth/login', {
            role: 'student',
            username: `${tag}_R1`,
            password: 'InitialPass1!'
        });
        assert.strictEqual(stLogin.status, 200);
        created.sids.push(student.getSid());

        for (let i = 1; i <= 3; i++) {
            const qRes = await student('POST', '/api/queries', {
                subject: `${tag} Query ${i}`,
                message: `Help desk message ${i}`
            });
            assert.strictEqual(qRes.status, 201);
            created.queries.push(qRes.data.id);
        }

        const resolveRes = await admin('POST', `/api/queries/${created.queries[0]}/resolve`, {
            response: 'Resolved during Phase 4 verification'
        });
        assert.strictEqual(resolveRes.status, 200);

        // --- 4. Forgot Password & OTP Reset Flow ---
        // 4a. Non-disclosure check: unregistered vs registered email must produce identical 200 response
        const fpUnknown = await anon('POST', '/api/auth/forgot-password', {
            email: `missing_${tag.toLowerCase()}@example.test`,
            role: 'student'
        });
        const fpKnown = await anon('POST', '/api/auth/forgot-password', {
            email: resetStudentEmail,
            role: 'student'
        });
        assert.strictEqual(fpUnknown.status, 200);
        assert.strictEqual(fpKnown.status, 200);
        assert.strictEqual(fpUnknown.data.message, fpKnown.data.message, 'Forgot password must not leak registered email existence');

        // 4b. Verify hashed OTP record in DB
        const otpRow1 = await db.getAsync(
            'SELECT * FROM password_resets WHERE role = ? AND account_id = ? AND used = 0 ORDER BY id DESC LIMIT 1',
            ['student', created.students[0]]
        );
        assert.ok(otpRow1, 'OTP reset record must exist');
        assert.ok(otpRow1.otp_hash.startsWith('$2'), 'OTP must be bcrypt-hashed');
        assert.ok(!/^\d{6}$/.test(otpRow1.otp_hash), 'Plaintext OTP must never be stored');

        // 4c. Wrong OTP attempt counting & lockout after 5 attempts
        let wrongGuess = '000000';
        if (await bcrypt.compare(wrongGuess, otpRow1.otp_hash)) wrongGuess = '000001';
        for (let attempt = 1; attempt <= 4; attempt++) {
            const bad = await anon('POST', '/api/auth/verify-otp', {
                email: resetStudentEmail,
                role: 'student',
                otp: wrongGuess
            });
            assert.strictEqual(bad.status, 400);
            assert.strictEqual(bad.data.valid, false);
        }
        const locked = await anon('POST', '/api/auth/verify-otp', {
            email: resetStudentEmail,
            role: 'student',
            otp: wrongGuess
        });
        assert.strictEqual(locked.status, 429, '5th invalid OTP attempt must trigger lockout');

        // 4d. Expired OTP rejection
        const fpForExpiry = await anon('POST', '/api/auth/forgot-password', {
            email: resetStudentEmail,
            role: 'student'
        });
        assert.strictEqual(fpForExpiry.status, 200);
        const otpRowExp = await db.getAsync(
            'SELECT * FROM password_resets WHERE role = ? AND account_id = ? AND used = 0 ORDER BY id DESC LIMIT 1',
            ['student', created.students[0]]
        );
        await db.runAsync('UPDATE password_resets SET expires_at = ? WHERE id = ?', [Date.now() - 10000, otpRowExp.id]);
        const expiredRes = await anon('POST', '/api/auth/verify-otp', {
            email: resetStudentEmail,
            role: 'student',
            otp: '123456'
        });
        assert.strictEqual(expiredRes.status, 400);
        assert.match(expiredRes.data.error, /expired/i);

        // 4e. Valid OTP verify + Reset Password + OTP Reuse Prevention
        const fpValid = await anon('POST', '/api/auth/forgot-password', {
            email: resetStudentEmail,
            role: 'student'
        });
        assert.strictEqual(fpValid.status, 200);
        const activeRow = await db.getAsync(
            'SELECT * FROM password_resets WHERE role = ? AND account_id = ? AND used = 0 ORDER BY id DESC LIMIT 1',
            ['student', created.students[0]]
        );
        assert.ok(activeRow);

        const knownOtp = '654321';
        const knownOtpHash = await bcrypt.hash(knownOtp, 10);
        await db.runAsync('UPDATE password_resets SET otp_hash = ? WHERE id = ?', [knownOtpHash, activeRow.id]);

        const verifyOk = await anon('POST', '/api/auth/verify-otp', {
            email: resetStudentEmail,
            role: 'student',
            otp: knownOtp
        });
        assert.strictEqual(verifyOk.status, 200);
        assert.strictEqual(verifyOk.data.valid, true);

        const mismatchReset = await anon('POST', '/api/auth/reset-password', {
            email: resetStudentEmail,
            role: 'student',
            otp: knownOtp,
            new_password: 'NewPass456!',
            confirm_password: 'DifferentPass!'
        });
        assert.strictEqual(mismatchReset.status, 400);

        const resetOk = await anon('POST', '/api/auth/reset-password', {
            email: resetStudentEmail,
            role: 'student',
            otp: knownOtp,
            new_password: 'NewPass456!',
            confirm_password: 'NewPass456!'
        });
        assert.strictEqual(resetOk.status, 200);

        // Reuse must fail
        const reuseVerify = await anon('POST', '/api/auth/verify-otp', {
            email: resetStudentEmail,
            role: 'student',
            otp: knownOtp
        });
        assert.strictEqual(reuseVerify.status, 400);

        const reuseReset = await anon('POST', '/api/auth/reset-password', {
            email: resetStudentEmail,
            role: 'student',
            otp: knownOtp,
            new_password: 'AnotherPass99!',
            confirm_password: 'AnotherPass99!'
        });
        assert.strictEqual(reuseReset.status, 400);

        // Old password must fail; new password must succeed
        const oldPwLogin = await anon('POST', '/api/auth/login', {
            role: 'student',
            username: `${tag}_R1`,
            password: 'InitialPass1!'
        });
        assert.strictEqual(oldPwLogin.status, 401);

        const newPwLogin = await anon('POST', '/api/auth/login', {
            role: 'student',
            username: `${tag}_R1`,
            password: 'NewPass456!'
        });
        assert.strictEqual(newPwLogin.status, 200);
        created.sids.push(anon.getSid());

        // --- 5. Server-Side Pagination + Search/Filters + Backward Compatibility ---
        // Students pagination
        const stUnpag = await admin('GET', `/api/students?search=${encodeURIComponent(tag)}`);
        assert.strictEqual(stUnpag.status, 200);
        assert.ok(Array.isArray(stUnpag.data) && stUnpag.data.length === 5);

        const stPage1 = await admin('GET', `/api/students?page=1&limit=2&search=${encodeURIComponent(tag)}`);
        const stPage2 = await admin('GET', `/api/students?page=2&limit=2&search=${encodeURIComponent(tag)}`);
        assert.strictEqual(stPage1.status, 200);
        assert.strictEqual(stPage1.data.data.length, 2);
        assert.strictEqual(stPage1.data.pagination.total, 5);
        assert.strictEqual(stPage1.data.pagination.totalPages, 3);
        assert.strictEqual(stPage2.data.data.length, 2);
        assert.notStrictEqual(stPage1.data.data[0].id, stPage2.data.data[0].id);

        // Exams pagination
        const exPage = await admin('GET', `/api/exams?page=1&limit=2&search=${encodeURIComponent(tag)}`);
        assert.strictEqual(exPage.status, 200);
        assert.strictEqual(exPage.data.data.length, 2);
        assert.strictEqual(exPage.data.pagination.total, 3);

        // Results pagination
        const rsPage = await admin('GET', `/api/results?page=1&limit=2&search=${encodeURIComponent(tag)}`);
        assert.strictEqual(rsPage.status, 200);
        assert.strictEqual(rsPage.data.data.length, 2);
        assert.strictEqual(rsPage.data.pagination.total, 3);

        // Queries pagination + status filter
        const qPage = await admin('GET', `/api/queries?page=1&limit=2&status=Pending&search=${encodeURIComponent(tag)}`);
        assert.strictEqual(qPage.status, 200);
        assert.strictEqual(qPage.data.data.length, 2);
        assert.strictEqual(qPage.data.pagination.total, 2);

        // Notices pagination + priority filter
        const nPage = await admin('GET', `/api/notices?page=1&limit=1&priority=Urgent&search=${encodeURIComponent(tag)}`);
        assert.strictEqual(nPage.status, 200);
        assert.strictEqual(nPage.data.data.length, 1);
        assert.strictEqual(nPage.data.pagination.total, 1);

        // Seating / Attendance pagination + summary counts across full result set
        const sPage = await admin('GET', `/api/seating?page=1&limit=2&exam_id=${created.exams[0]}`);
        assert.strictEqual(sPage.status, 200);
        assert.strictEqual(sPage.data.data.length, 2);
        assert.strictEqual(sPage.data.pagination.total, 5);
        assert.strictEqual(sPage.data.pagination.summary.total, 5);
        assert.strictEqual(sPage.data.pagination.summary.present, 1);
        assert.strictEqual(sPage.data.pagination.summary.pending, 4);

        // --- 5b. Per-User Independent Preferences & Profile Settings ---
        const unauthPref = await makeClient(() => currentBaseUrl)('GET', '/api/preferences');
        assert.strictEqual(unauthPref.status, 401);

        // Student 1 customizes their own settings
        const st1PrefInit = await student('GET', '/api/preferences');
        assert.strictEqual(st1PrefInit.status, 200);
        assert.strictEqual(st1PrefInit.data.preferences.accent_color, 'emerald');

        const st1PrefSave = await student('PUT', '/api/preferences', {
            theme_mode: 'dark',
            accent_color: 'crimson',
            ui_density: 'compact',
            font_scale: 'large',
            default_page_size: 20,
            email_notifications: false,
            show_dashboard_notices: false
        });
        assert.strictEqual(st1PrefSave.status, 200);
        assert.strictEqual(st1PrefSave.data.preferences.accent_color, 'crimson');
        assert.strictEqual(st1PrefSave.data.preferences.default_page_size, 20);

        // Partial update preserves prior settings
        const st1PrefPartial = await student('PUT', '/api/preferences', { reduced_motion: true });
        assert.strictEqual(st1PrefPartial.status, 200);
        assert.strictEqual(st1PrefPartial.data.preferences.accent_color, 'crimson');
        assert.strictEqual(st1PrefPartial.data.preferences.reduced_motion, true);

        // Validation: invalid accent & forbidden admin landing page for student
        const st1BadAccent = await student('PUT', '/api/preferences', { accent_color: 'neon-pink' });
        assert.strictEqual(st1BadAccent.status, 400);
        const st1BadSection = await student('PUT', '/api/preferences', { default_section: 'audit-logs' });
        assert.strictEqual(st1BadSection.status, 400);

        // Student 2 logs in independently -> keeps own defaults (isolated from Student 1)
        const st2Login = await student2('POST', '/api/auth/login', {
            role: 'student',
            username: `${tag}_R2`,
            password: 'InitialPass1!'
        });
        assert.strictEqual(st2Login.status, 200);
        created.sids.push(student2.getSid());
        const st2Pref = await student2('GET', '/api/preferences');
        assert.strictEqual(st2Pref.status, 200);
        assert.strictEqual(st2Pref.data.preferences.accent_color, 'emerald');
        assert.strictEqual(st2Pref.data.preferences.theme_mode, 'light');
        assert.strictEqual(st2Pref.data.preferences.default_page_size, 10);

        // Invigilator & Admin each customize independently across roles
        const invLogin = await invigClient('POST', '/api/auth/login', {
            role: 'invigilator',
            username: `${tag}_INV`,
            password: 'InvigPass1!'
        });
        assert.strictEqual(invLogin.status, 200);
        created.sids.push(invigClient.getSid());

        const invPrefSave = await invigClient('PUT', '/api/preferences', {
            theme_mode: 'system',
            accent_color: 'teal',
            invig_default_view: 'qr',
            qr_auto_present: true
        });
        assert.strictEqual(invPrefSave.status, 200);
        assert.strictEqual(invPrefSave.data.preferences.invig_default_view, 'qr');
        assert.strictEqual(invPrefSave.data.preferences.qr_auto_present, true);

        const adminPrefSave = await admin('PUT', '/api/preferences', {
            accent_color: 'violet',
            default_section: 'analytics',
            default_page_size: 50
        });
        assert.strictEqual(adminPrefSave.status, 200);
        assert.strictEqual(adminPrefSave.data.preferences.default_section, 'analytics');

        // Re-verify Student 1 settings were completely unaffected by Student 2, Invigilator, and Admin
        const st1PrefVerify = await student('GET', '/api/preferences');
        assert.strictEqual(st1PrefVerify.data.preferences.accent_color, 'crimson');
        assert.strictEqual(st1PrefVerify.data.preferences.theme_mode, 'dark');
        assert.strictEqual(st1PrefVerify.data.preferences.email_notifications, false);

        // Profile update applies only to calling user & updates session username
        const st1ProfileRes = await student('PUT', '/api/profile', {
            name: 'Phase4 Student 1 Custom',
            email: resetStudentEmail
        });
        assert.strictEqual(st1ProfileRes.status, 200);
        const st1SessAfterProfile = await student('GET', '/api/auth/session');
        assert.strictEqual(st1SessAfterProfile.data.username, 'Phase4 Student 1 Custom');
        const st2SessCheck = await student2('GET', '/api/auth/session');
        assert.strictEqual(st2SessCheck.data.username, 'Phase4 Student 2');

        // Reset defaults on Invigilator
        const invReset = await invigClient('DELETE', '/api/preferences');
        assert.strictEqual(invReset.status, 200);
        assert.strictEqual(invReset.data.preferences.accent_color, 'emerald');
        assert.strictEqual(invReset.data.preferences.invig_default_view, 'table');

        // --- 5c. Live Invigilator Hall Check-In ("Reported for Duty") ---
        const assignsRes = await admin('GET', `/api/assignments?exam_id=${created.exams[0]}`);
        assert.strictEqual(assignsRes.status, 200);
        assert.strictEqual(assignsRes.data.length, 1);
        let targetAssign = assignsRes.data[0];
        assert.strictEqual(targetAssign.checkin_status, 'Pending');
        assert.strictEqual(targetAssign.student_count, 5);

        // Student must be blocked (403) from checking in
        const stCheckinDenied = await student('POST', `/api/assignments/${targetAssign.id}/checkin`, { status: 'Reported' });
        assert.strictEqual(stCheckinDenied.status, 403);

        // Invalid status must return 400
        const badStatusRes = await admin('POST', `/api/assignments/${targetAssign.id}/checkin`, { status: 'InvalidStatus' });
        assert.strictEqual(badStatusRes.status, 400);

        // Admin marks duty reported first
        const adminCheckinRes = await admin('POST', `/api/assignments/${targetAssign.id}/checkin`, {
            status: 'Reported',
            note: 'Admin initial mark'
        });
        assert.strictEqual(adminCheckinRes.status, 200);
        assert.strictEqual(adminCheckinRes.data.assignment.checkin_status, 'Reported');
        assert.ok(adminCheckinRes.data.assignment.checked_in_at);

        // If another invigilator got assigned initially, verify invigClient cannot check in for someone else (403), then reassign via swap & check reset
        if (Number(targetAssign.invigilator_id) !== Number(created.invigilators[0])) {
            const otherCheckin = await invigClient('POST', `/api/assignments/${targetAssign.id}/checkin`, { status: 'Reported' });
            assert.strictEqual(otherCheckin.status, 403, 'Invigilator must not check in for another invigilator duty');

            const swapReq = await admin('POST', '/api/duty-swaps', {
                assignment_id: targetAssign.id,
                suggested_invigilator_id: created.invigilators[0],
                reason: 'Phase 4 check-in test reassignment'
            });
            assert.strictEqual(swapReq.status, 201);
            const swapResolve = await admin('POST', `/api/duty-swaps/${swapReq.data.id}/resolve`, {
                action: 'approve',
                replacement_invigilator_id: created.invigilators[0],
                admin_note: 'Reassigned to test invigilator'
            });
            assert.strictEqual(swapResolve.status, 200);

            const afterSwapAssign = await admin('GET', `/api/assignments?exam_id=${created.exams[0]}`);
            targetAssign = afterSwapAssign.data[0];
            assert.strictEqual(Number(targetAssign.invigilator_id), Number(created.invigilators[0]));
            assert.strictEqual(targetAssign.checkin_status, 'Pending', 'Swap approval must reset check-in status to Pending');
            assert.strictEqual(targetAssign.checked_in_at, null);
        } else {
            await admin('POST', `/api/assignments/${targetAssign.id}/checkin`, { status: 'Pending' });
        }

        // Assigned invigilator views duties & reports for duty with note
        const myAssigns = await invigClient('GET', '/api/assignments');
        assert.strictEqual(myAssigns.status, 200);
        assert.ok(myAssigns.data.some((a) => a.id === targetAssign.id && a.checkin_status === 'Pending'));

        const invCheckin = await invigClient('POST', `/api/assignments/${targetAssign.id}/checkin`, {
            status: 'Reported',
            note: 'Reached hall, seating verified'
        });
        assert.strictEqual(invCheckin.status, 200);
        assert.strictEqual(invCheckin.data.assignment.checkin_status, 'Reported');
        assert.strictEqual(invCheckin.data.assignment.checkin_note, 'Reached hall, seating verified');
        assert.ok(invCheckin.data.assignment.checked_in_at);

        // Filter & stats verification
        const reportedList = await admin('GET', `/api/assignments?exam_id=${created.exams[0]}&checkin_status=Reported`);
        assert.strictEqual(reportedList.status, 200);
        assert.strictEqual(reportedList.data.length, 1);

        const statsCheck = await admin('GET', '/api/stats');
        assert.strictEqual(statsCheck.status, 200);
        assert.ok(statsCheck.data.total_duties >= 1 && statsCheck.data.reported_duties >= 1);

        // Undo / reset check-in
        const invUndo = await invigClient('POST', `/api/assignments/${targetAssign.id}/checkin`, { status: 'Pending' });
        assert.strictEqual(invUndo.status, 200);
        assert.strictEqual(invUndo.data.assignment.checkin_status, 'Pending');
        assert.strictEqual(invUndo.data.assignment.checked_in_at, null);

        // Exercise downloads/exports & failed QR check-in for activity logging
        const htRes = await student('GET', '/api/export-hall-ticket');
        assert.strictEqual(htRes.status, 200);
        const dutyOrderRes = await admin('GET', `/api/export-duty-order?exam_id=${created.exams[0]}`);
        assert.strictEqual(dutyOrderRes.status, 200);
        const csvExportRes = await admin('GET', `/api/export-seating-csv?exam_id=${created.exams[0]}`);
        assert.strictEqual(csvExportRes.status, 200);
        const badQrRes = await invigClient('POST', '/api/attendance/qr-checkin', { token: 'EHMS1.999999.BAD.0000000000000000' });
        assert.strictEqual(badQrRes.status, 400);

        await student2('POST', '/api/auth/logout');
        await invigClient('POST', '/api/auth/logout');

        // --- 6. Audit Logs Verification, RBAC & Immutability ---
        // Non-admin (both student and invigilator) must be denied audit logs
        const stAuditForbidden = await student('GET', '/api/audit-logs');
        assert.strictEqual(stAuditForbidden.status, 403);
        const invTempClient = makeClient(() => currentBaseUrl);
        await invTempClient('POST', '/api/auth/login', { role: 'invigilator', username: `${tag}_INV`, password: 'InvigPass1!' });
        created.sids.push(invTempClient.getSid());
        const invAuditForbidden = await invTempClient('GET', '/api/audit-logs');
        assert.strictEqual(invAuditForbidden.status, 403);
        await invTempClient('POST', '/api/auth/logout');

        const unauthClient = makeClient(() => currentBaseUrl);
        const anonAuditDenied = await unauthClient('GET', '/api/audit-logs');
        assert.strictEqual(anonAuditDenied.status, 401);

        // Immutability: ordinary/admin users cannot modify or delete audit logs via API
        const delAudit = await admin('DELETE', '/api/audit-logs/1');
        assert.strictEqual(delAudit.status, 404);
        const putAudit = await admin('PUT', '/api/audit-logs/1', { description: 'tampered' });
        assert.strictEqual(putAudit.status, 404);
        const postAudit = await admin('POST', '/api/audit-logs', { action: 'FAKE', description: 'fake' });
        assert.strictEqual(postAudit.status, 404);

        // Audit log entries & filters
        const auditRes = await admin('GET', `/api/audit-logs?page=1&limit=100`);
        assert.strictEqual(auditRes.status, 200);
        assert.ok(Array.isArray(auditRes.data.data) && Array.isArray(auditRes.data.actions));
        const newAuditRows = auditRes.data.data.filter((l) => l.id > maxAuditBefore);
        const newActions = newAuditRows.map((l) => l.action);
        for (const expectedAction of [
            'LOGIN_SUCCESS',
            'LOGIN_FAILED',
            'STUDENT_CREATED',
            'INVIGILATOR_CREATED',
            'EXAM_CREATED',
            'EXAM_UPDATED',
            'HALL_CREATED',
            'SEATING_GENERATED',
            'ATTENDANCE_UPDATED',
            'QR_CHECKIN_FAILED',
            'HALL_TICKET_DOWNLOADED',
            'DUTY_ORDER_DOWNLOADED',
            'ATTENDANCE_EXPORTED',
            'RESULT_PUBLISHED',
            'NOTICE_CREATED',
            'QUERY_CREATED',
            'QUERY_RESOLVED',
            'PASSWORD_RESET_REQUESTED',
            'OTP_VERIFY_FAILED',
            'PASSWORD_RESET_SUCCESS',
            'PREFERENCES_UPDATED',
            'PREFERENCES_RESET',
            'PROFILE_UPDATED',
            'INVIGILATOR_CHECKIN',
            'INVIGILATOR_CHECKIN_RESET'
        ]) {
            assert.ok(newActions.includes(expectedAction), `Missing audit log action: ${expectedAction}`);
        }

        // Verify enriched descriptions & no secret leakage in logs
        const attLog = newAuditRows.find((l) => l.action === 'ATTENDANCE_UPDATED');
        assert.ok(attLog && attLog.description.includes(`${tag}_R1`), 'Attendance audit log must identify the student roll number');
        for (const l of newAuditRows) {
            assert.ok(!String(l.description).includes('NewPass456!') && !String(l.description).includes('InitialPass1!'), 'Plaintext passwords must never be logged');
            assert.ok(!String(l.description).includes(knownOtp), 'Plaintext OTPs must never be logged');
            assert.ok(!String(l.ip_address || '').includes('::ffff:'), 'IP address should be normalized');
        }

        const filteredAudit = await admin('GET', `/api/audit-logs?page=1&limit=5&role=student&action=QUERY_CREATED&search=${encodeURIComponent(tag)}`);
        assert.strictEqual(filteredAudit.status, 200);
        assert.ok(filteredAudit.data.data.length >= 1);
        assert.ok(filteredAudit.data.data.every((r) => r.role === 'student' && r.action === 'QUERY_CREATED'));

        // --- 7. Logout Session Destruction + Logout Audit ---
        const studentSidBeforeLogout = student.getSid();
        const stLogout = await student('POST', '/api/auth/logout');
        assert.strictEqual(stLogout.status, 200);

        const stAfterLogout = await student('GET', '/api/auth/session');
        assert.strictEqual(stAfterLogout.status, 200);
        assert.strictEqual(stAfterLogout.data.loggedIn, false);

        const stQueriesAfterLogout = await student('GET', '/api/queries');
        assert.strictEqual(stQueriesAfterLogout.status, 401);

        const sessRowAfterLogout = await dbGet(sessDb, 'SELECT sid FROM sessions WHERE sid = ?', [studentSidBeforeLogout]);
        assert.ok(!sessRowAfterLogout, 'Session row must be removed from SQLite on logout');

        const logoutAudit = await admin('GET', '/api/audit-logs?page=1&limit=10&action=LOGOUT&role=student');
        assert.strictEqual(logoutAudit.status, 200);
        assert.ok(logoutAudit.data.data.some((l) => l.id > maxAuditBefore && l.action === 'LOGOUT'), 'Logout must be audited');

        await admin('POST', '/api/auth/logout');

        console.log('Phase 4 integration tests PASSED (OTP reset, persistent sessions, regeneration, logout, audit logs, pagination).');
    } finally {
        // Cleanup all temporary Phase 4 test records
        for (const id of created.queries) await db.runAsync('DELETE FROM queries WHERE id = ?', [id]).catch(() => {});
        for (const id of created.notices) await db.runAsync('DELETE FROM notices WHERE id = ?', [id]).catch(() => {});
        for (const id of created.results) await db.runAsync('DELETE FROM results WHERE id = ?', [id]).catch(() => {});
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
            await db.runAsync('DELETE FROM password_resets WHERE role = ? AND account_id = ?', ['student', id]).catch(() => {});
            await db.runAsync('DELETE FROM queries WHERE student_id = ?', [id]).catch(() => {});
            await db.runAsync('DELETE FROM seating WHERE student_id = ?', [id]).catch(() => {});
            await db.runAsync('DELETE FROM results WHERE student_id = ?', [id]).catch(() => {});
            await db.runAsync('DELETE FROM students WHERE id = ?', [id]).catch(() => {});
        }
        for (const id of created.invigilators) {
            await db.runAsync('DELETE FROM assignments WHERE invigilator_id = ?', [id]).catch(() => {});
            await db.runAsync("DELETE FROM user_preferences WHERE role = 'invigilator' AND account_id = ?", [id]).catch(() => {});
            await db.runAsync('DELETE FROM users WHERE id = ?', [id]).catch(() => {});
        }
        const adminRow = await db.getAsync("SELECT id FROM users WHERE role = 'admin' ORDER BY id ASC LIMIT 1");
        if (adminRow) {
            if (savedAdminPrefsRow) {
                await db.runAsync("UPDATE user_preferences SET preferences_json = ? WHERE role = 'admin' AND account_id = ?", [savedAdminPrefsRow.preferences_json, adminRow.id]).catch(() => {});
            } else {
                await db.runAsync("DELETE FROM user_preferences WHERE role = 'admin' AND account_id = ?", [adminRow.id]).catch(() => {});
            }
        }
        await db.runAsync('DELETE FROM audit_logs WHERE id > ?', [maxAuditBefore]).catch(() => {});
        for (const sid of created.sids.filter(Boolean)) {
            await dbRun(sessDb, 'DELETE FROM sessions WHERE sid = ?', [sid]).catch(() => {});
        }
        await new Promise((resolve) => sessDb.close(() => resolve()));
        if (server2) await new Promise((resolve) => server2.close(() => resolve()));
        else if (server1.listening) await new Promise((resolve) => server1.close(() => resolve()));
        for (const store of [app.locals.sessionStore, app2Ref?.locals?.sessionStore].filter(Boolean)) {
            if (store.db) await new Promise((resolve) => store.db.close(() => resolve()));
        }
        await new Promise((resolve) => db.close(() => resolve()));
    }
}

(async () => {
    runThemeAndUiChecks();
    await runIntegrationTests();
    console.log('ALL PHASE 4 TESTS PASSED!');
})().catch((err) => {
    console.error('PHASE 4 TEST FAILED:', err);
    process.exitCode = 1;
});
