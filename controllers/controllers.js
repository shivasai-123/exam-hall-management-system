const db = require('../database/db');
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const PDFDocument = require('pdfkit');
const nodemailer = require('nodemailer');
const xlsx = require('xlsx');
const cron = require('node-cron');
const fs = require('fs');
const path = require('path');
const {
    VALID_MODES,
    cleanUpper,
    parseTargetList,
    formatTargetList,
    isTimeOverlap,
    isEligibilityOverlap,
    filterEligibleStudents,
    computeHallDimensions,
    countAdjacentConflicts,
    allocateHallSeats
} = require('../utils/seatingAlgorithm');
const {
    calculateGrade,
    normalizeSpreadsheetDate,
    normalizeSpreadsheetTime,
    buildSampleTemplateBuffer
} = require('../utils/academicHelpers');
const {
    TOKEN_PREFIX,
    createQrToken,
    verifyQrToken,
    generateQrBuffer,
    generateQrDataUrl
} = require('../utils/qrHelpers');

const SALT_ROUNDS = 10;
const OTP_EXPIRY_MINUTES = Math.max(1, Number(process.env.OTP_EXPIRY_MINUTES) || 10);
const BASE_URL = (process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/+$/, '');
const uploadsRoot = path.resolve(__dirname, '../public/uploads');

const DEFAULT_USER_PREFERENCES = Object.freeze({
    theme_mode: 'light',
    accent_color: 'emerald',
    ui_density: 'comfortable',
    font_scale: 'medium',
    reduced_motion: false,
    default_page_size: 10,
    default_section: 'dashboard',
    invig_default_view: 'table',
    qr_auto_present: false,
    email_notifications: true,
    show_dashboard_notices: true
});

const ALLOWED_ACCENTS = ['emerald', 'teal', 'violet', 'crimson', 'amber', 'terracotta'];
const ALLOWED_SECTIONS_BY_ROLE = {
    admin: [
        'dashboard', 'manage-exams', 'manage-halls', 'manage-students', 'manage-invigilators',
        'generate-seating', 'reports', 'manage-results', 'help-desk-admin', 'manage-notices',
        'duty-swaps', 'analytics', 'audit-logs', 'preferences'
    ],
    invigilator: ['dashboard', 'preferences'],
    student: ['dashboard', 'preferences']
};

function sanitizeUserPreferences(rawInput, basePrefs = DEFAULT_USER_PREFERENCES, role = 'student') {
    const merged = { ...DEFAULT_USER_PREFERENCES, ...(basePrefs || {}) };
    const src = rawInput && typeof rawInput === 'object' ? rawInput : {};
    const errors = [];

    if (src.theme_mode !== undefined) {
        const val = cleanStr(src.theme_mode).toLowerCase();
        if (!['light', 'dark', 'system'].includes(val)) errors.push('Invalid theme mode.');
        else merged.theme_mode = val;
    }
    if (src.accent_color !== undefined) {
        const val = cleanStr(src.accent_color).toLowerCase();
        if (!ALLOWED_ACCENTS.includes(val)) errors.push('Invalid accent color.');
        else merged.accent_color = val;
    }
    if (src.ui_density !== undefined) {
        const val = cleanStr(src.ui_density).toLowerCase();
        if (!['comfortable', 'compact'].includes(val)) errors.push('Invalid UI density.');
        else merged.ui_density = val;
    }
    if (src.font_scale !== undefined) {
        const val = cleanStr(src.font_scale).toLowerCase();
        if (!['small', 'medium', 'large'].includes(val)) errors.push('Invalid font size.');
        else merged.font_scale = val;
    }
    if (src.default_page_size !== undefined) {
        const num = Number(src.default_page_size);
        if (![10, 20, 50].includes(num)) errors.push('Default page size must be 10, 20, or 50.');
        else merged.default_page_size = num;
    }
    if (src.default_section !== undefined) {
        const sec = cleanStr(src.default_section);
        const allowed = ALLOWED_SECTIONS_BY_ROLE[role] || ['dashboard', 'preferences'];
        if (!allowed.includes(sec)) errors.push('Invalid default landing section for your role.');
        else merged.default_section = sec;
    }
    if (src.invig_default_view !== undefined) {
        const view = cleanStr(src.invig_default_view).toLowerCase();
        if (!['table', 'grid', 'qr'].includes(view)) errors.push('Invalid invigilator default view.');
        else merged.invig_default_view = view;
    }
    for (const boolKey of ['reduced_motion', 'qr_auto_present', 'email_notifications', 'show_dashboard_notices']) {
        if (src[boolKey] !== undefined) {
            merged[boolKey] = Boolean(src[boolKey]);
        }
    }

    return { preferences: merged, error: errors[0] || null };
}

let cronTask = null;

// --- HELPERS ---

async function logAudit(actorOrReq, action, description) {
    try {
        let userId = null;
        let identifier = 'anonymous';
        let role = 'anonymous';
        let ip = '';

        if (actorOrReq && actorOrReq.session !== undefined) {
            userId = actorOrReq.session.userId || null;
            identifier = actorOrReq.session.accountIdentifier || actorOrReq.session.username || 'anonymous';
            role = actorOrReq.session.role || 'anonymous';
            ip = actorOrReq.ip || actorOrReq.headers?.['x-forwarded-for'] || '';
        } else if (actorOrReq && typeof actorOrReq === 'object') {
            userId = actorOrReq.userId ?? null;
            identifier = actorOrReq.identifier || 'anonymous';
            role = actorOrReq.role || 'anonymous';
            ip = actorOrReq.ip || '';
        }

        const cleanIp = String(ip).split(',')[0].trim().replace(/^::ffff:/, '');
        await db.runAsync(
            'INSERT INTO audit_logs (user_id, user_identifier, role, action, description, ip_address) VALUES (?, ?, ?, ?, ?, ?)',
            [userId, String(identifier).slice(0, 120), String(role).slice(0, 40), String(action).slice(0, 80), String(description).slice(0, 500), cleanIp.slice(0, 64)]
        );
    } catch (err) {
        console.error('Audit log error:', err.message);
    }
}

function getPaginationParams(query = {}) {
    const paginated = query.page !== undefined || query.limit !== undefined || query.paginated === '1';
    const page = Math.max(1, parseInt(query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 20));
    const offset = (page - 1) * limit;
    return { paginated, page, limit, offset };
}

async function queryPaginatedList({ selectSql, countSql, whereSql = '', orderSql = '', params = [], query = {}, transformRow = null, extraSummary = null }) {
    const pg = getPaginationParams(query);
    if (!pg.paginated) {
        const rows = await db.allAsync(`${selectSql} ${whereSql} ${orderSql}`, params);
        return transformRow ? rows.map(transformRow) : rows;
    }

    const [countRow, rows] = await Promise.all([
        db.getAsync(`${countSql} ${whereSql}`, params),
        db.allAsync(`${selectSql} ${whereSql} ${orderSql} LIMIT ? OFFSET ?`, [...params, pg.limit, pg.offset])
    ]);
    const total = Number(countRow?.total || 0);
    const totalPages = Math.max(1, Math.ceil(total / pg.limit));
    const data = transformRow ? rows.map(transformRow) : rows;

    const pagination = {
        page: pg.page,
        limit: pg.limit,
        total,
        totalPages
    };
    if (extraSummary) {
        Object.assign(pagination, extraSummary);
    }
    return { data, pagination };
}

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function escapeCsvCell(value) {
    const str = String(value ?? '');
    if (/[",\n\r]/.test(str)) {
        return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
}

function cleanStr(value) {
    return (value === undefined || value === null) ? '' : String(value).trim();
}

function isPositiveInt(value) {
    const num = Number(value);
    return Number.isInteger(num) && num > 0;
}

function isValidDate(value) {
    return /^\d{4}-\d{2}-\d{2}$/.test(cleanStr(value));
}

function isValidTime(value) {
    return /^\d{2}:\d{2}$/.test(cleanStr(value));
}

function safeUnlinkUpload(publicRelativePath) {
    if (!publicRelativePath || typeof publicRelativePath !== 'string') return;
    const candidate = path.resolve(__dirname, '../public', publicRelativePath.replace(/^\/+/, ''));
    if (!candidate.startsWith(uploadsRoot)) return;
    if (fs.existsSync(candidate)) {
        try {
            fs.unlinkSync(candidate);
        } catch (err) {
            console.warn('Could not delete old upload:', err.message);
        }
    }
}

function handleDbError(res, err, fallbackMessage = 'Database error') {
    if (!err) return res.status(500).json({ error: fallbackMessage });
    if (err.message && err.message.includes('UNIQUE constraint failed')) {
        return res.status(409).json({ error: 'A record with this unique value already exists.' });
    }
    if (err.message && err.message.includes('FOREIGN KEY constraint failed')) {
        return res.status(400).json({ error: 'Referenced record does not exist or is in use.' });
    }
    console.error(fallbackMessage + ':', err.message);
    return res.status(500).json({ error: fallbackMessage, details: process.env.NODE_ENV === 'production' ? undefined : err.message });
}

function createTransporter() {
    if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) return null;
    return nodemailer.createTransport({
        service: 'gmail',
        auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS }
    });
}

// --- AUTOMATED REMINDERS (Once daily at 09:00 server time) ---

exports.startReminderCron = () => {
    if (cronTask) return cronTask;
    cronTask = cron.schedule('0 9 * * *', () => {
        const tomorrow = new Date();
        tomorrow.setDate(tomorrow.getDate() + 1);
        const dateStr = tomorrow.toISOString().split('T')[0];

        db.all(
            `SELECT st.email AS student_email, st.name AS student_name, st.roll_no,
                    e.subject_name, e.exam_date, e.start_time, e.end_time,
                    h.hall_name, s.seat_number, u.name AS teacher_name
             FROM seating s
             JOIN students st ON s.student_id = st.id
             JOIN exams e ON s.exam_id = e.id
             JOIN halls h ON s.hall_id = h.id
             LEFT JOIN assignments a ON (a.exam_id = s.exam_id AND a.hall_id = s.hall_id)
             LEFT JOIN users u ON a.invigilator_id = u.id
             WHERE e.exam_date = ?`,
            [dateStr],
            (err, rows) => {
                if (!err && rows && rows.length > 0) {
                    sendEmailNotifications(rows, 'Exam Reminder: Your exam is tomorrow!')
                        .catch((e) => console.error('Cron email error:', e.message));
                }
            }
        );
    });
    return cronTask;
};

/* ===========================
   AUTHENTICATION & RECOVERY LOGIC
   =========================== */

exports.login = (req, res) => {
    const username = cleanStr(req.body.username);
    const password = String(req.body.password || '');
    const role = cleanStr(req.body.role);

    if (!username || !password || !['student', 'invigilator', 'admin'].includes(role)) {
        return res.status(400).json({ error: 'Valid role, username/email, and password are required.' });
    }

    const query = role === 'student'
        ? 'SELECT * FROM students WHERE email = ? OR roll_no = ?'
        : 'SELECT * FROM users WHERE (username = ? OR email = ?) AND role = ?';
    const params = role === 'student'
        ? [username, username]
        : [username, username, role];

    db.get(query, params, async (err, user) => {
        if (err) return handleDbError(res, err, 'Database error');
        if (!user) {
            await logAudit({ identifier: username, role, ip: req.ip }, 'LOGIN_FAILED', `Failed login attempt for "${username}" (${role})`);
            return res.status(401).json({ error: 'Invalid credentials or role.' });
        }

        const uniqueCode = role === 'student' ? user.roll_no : user.username;
        const accountIdent = user.name && uniqueCode && user.name !== uniqueCode
            ? `${user.name} (${uniqueCode})`
            : (user.name || uniqueCode);

        bcrypt.compare(password, user.password, async (cmpErr, match) => {
            if (cmpErr) return res.status(500).json({ error: 'Authentication error.' });
            if (!match) {
                await logAudit({ userId: user.id, identifier: accountIdent, role, ip: req.ip }, 'LOGIN_FAILED', `Invalid password attempt for ${accountIdent} (${role})`);
                return res.status(401).json({ error: 'Invalid credentials or role.' });
            }

            // Regenerate session ID to prevent session fixation
            req.session.regenerate((regenErr) => {
                if (regenErr) return res.status(500).json({ error: 'Session error.' });
                req.session.userId = user.id;
                req.session.role = role;
                req.session.username = user.name || uniqueCode;
                req.session.accountIdentifier = accountIdent;
                req.session.save(async () => {
                    await logAudit(req, 'LOGIN_SUCCESS', `Signed in as ${role} (${accountIdent})`);
                    res.json({
                        message: 'Login successful',
                        redirect: '/html/dashboard.html',
                        role
                    });
                });
            });
        });
    });
};

exports.register = (req, res) => {
    const role = cleanStr(req.body.role);
    const name = cleanStr(req.body.name);
    const email = cleanStr(req.body.email).toLowerCase();
    const password = String(req.body.password || '');
    const confirmPassword = String(req.body.confirm_password || '');

    if (!role || !name || !email || !password) {
        return res.status(400).json({ error: 'All required fields must be filled out.' });
    }
    if (role === 'admin') {
        return res.status(403).json({ error: 'Admin accounts cannot be created via public registration.' });
    }
    if (!['student', 'invigilator'].includes(role)) {
        return res.status(400).json({ error: 'Invalid role selected.' });
    }
    if (password.length < 6) {
        return res.status(400).json({ error: 'Password must be at least 6 characters long.' });
    }
    if (password !== confirmPassword) {
        return res.status(400).json({ error: 'Passwords do not match.' });
    }

    bcrypt.hash(password, SALT_ROUNDS, (hashErr, hash) => {
        if (hashErr) return res.status(500).json({ error: 'Encryption error.' });

        if (role === 'student') {
            const rollNo = cleanStr(req.body.roll_no).toUpperCase();
            const department = cleanStr(req.body.department).toUpperCase();
            const section = cleanStr(req.body.section || 'A').toUpperCase();
            const yearSemester = cleanStr(req.body.year_semester);
            const fatherName = cleanStr(req.body.father_name);

            if (!rollNo || !department) {
                return res.status(400).json({ error: 'Roll Number and Department are required for students.' });
            }

            db.run(
                `INSERT INTO students (roll_no, name, father_name, email, department, section, year_semester, password)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [rollNo, name, fatherName, email, department, section, yearSemester, hash],
                async function (err) {
                    if (err) {
                        if (err.message.includes('UNIQUE')) {
                            return res.status(409).json({ error: 'A student with this Roll Number already exists.' });
                        }
                        return handleDbError(res, err, 'Student registration failed');
                    }
                    await logAudit({ userId: this.lastID, identifier: rollNo, role: 'student', ip: req.ip }, 'REGISTER', `Student self-registered: ${name} (${rollNo})`);
                    res.status(201).json({ message: 'Student account created successfully!' });
                }
            );
        } else {
            const employeeId = cleanStr(req.body.employee_id).toUpperCase();
            const department = cleanStr(req.body.department || req.body.department_invig).toUpperCase();
            const phone = cleanStr(req.body.phone || req.body.contact);

            if (!employeeId) {
                return res.status(400).json({ error: 'Employee ID is required for invigilators.' });
            }

            db.run(
                `INSERT INTO users (username, password, role, name, department, contact, email, employee_id, phone)
                 VALUES (?, ?, 'invigilator', ?, ?, ?, ?, ?, ?)`,
                [employeeId, hash, name, department, phone, email, employeeId, phone],
                async function (err) {
                    if (err) {
                        if (err.message.includes('UNIQUE')) {
                            return res.status(409).json({ error: 'An invigilator with this Employee ID already exists.' });
                        }
                        return handleDbError(res, err, 'Invigilator registration failed');
                    }
                    await logAudit({ userId: this.lastID, identifier: employeeId, role: 'invigilator', ip: req.ip }, 'REGISTER', `Invigilator self-registered: ${name} (${employeeId})`);
                    res.status(201).json({ message: 'Invigilator account created successfully!' });
                }
            );
        }
    });
};

exports.logout = async (req, res) => {
    const actor = {
        userId: req.session?.userId || null,
        identifier: req.session?.accountIdentifier || req.session?.username || 'anonymous',
        role: req.session?.role || 'anonymous',
        ip: req.ip
    };
    req.session.destroy(async (err) => {
        if (err) return res.status(500).json({ error: 'Logout failed.' });
        res.clearCookie('ehms.sid');
        if (actor.userId) {
            await logAudit(actor, 'LOGOUT', `Signed out (${actor.identifier})`);
        }
        res.json({ message: 'Logged out' });
    });
};

exports.checkSession = (req, res) => {
    if (!req.session || !req.session.userId) return res.json({ loggedIn: false });

    if (req.session.role === 'student') {
        db.get(
            'SELECT roll_no, name, father_name, department, section, year_semester, email, photo_path, signature_path FROM students WHERE id = ?',
            [req.session.userId],
            (err, st) => {
                if (err || !st) return res.json({ loggedIn: false });
                res.json({
                    loggedIn: true,
                    role: req.session.role,
                    username: st.name,
                    id: req.session.userId,
                    roll_no: st.roll_no,
                    department: st.department,
                    section: st.section,
                    year_semester: st.year_semester,
                    email: st.email,
                    photo_path: st.photo_path,
                    signature_path: st.signature_path
                });
            }
        );
    } else {
        db.get(
            'SELECT username, name, department, contact, phone, email, designation, admin_id, employee_id FROM users WHERE id = ?',
            [req.session.userId],
            (err, user) => {
                if (err || !user) return res.json({ loggedIn: false });
                res.json({
                    loggedIn: true,
                    role: req.session.role,
                    username: user.name || req.session.username,
                    account_username: user.username,
                    id: req.session.userId,
                    department: user.department,
                    contact: user.contact || user.phone || '',
                    email: user.email || '',
                    designation: user.designation || '',
                    admin_id: user.admin_id || '',
                    employee_id: user.employee_id || ''
                });
            }
        );
    }
};

exports.getPreferences = async (req, res) => {
    try {
        const row = await db.getAsync(
            'SELECT preferences_json, updated_at FROM user_preferences WHERE role = ? AND account_id = ?',
            [req.session.role, req.session.userId]
        );
        let stored = {};
        if (row && row.preferences_json) {
            try { stored = JSON.parse(row.preferences_json); } catch (_) { stored = {}; }
        }
        if (stored.accent_color === 'navy') stored.accent_color = 'emerald';
        else if (stored.accent_color === 'indigo') stored.accent_color = 'violet';
        const { preferences } = sanitizeUserPreferences(stored, DEFAULT_USER_PREFERENCES, req.session.role);
        res.json({
            preferences,
            defaults: DEFAULT_USER_PREFERENCES,
            updated_at: row?.updated_at || null
        });
    } catch (err) {
        handleDbError(res, err, 'Failed to load user preferences');
    }
};

exports.updatePreferences = async (req, res) => {
    try {
        const row = await db.getAsync(
            'SELECT preferences_json FROM user_preferences WHERE role = ? AND account_id = ?',
            [req.session.role, req.session.userId]
        );
        let current = {};
        if (row && row.preferences_json) {
            try { current = JSON.parse(row.preferences_json); } catch (_) { current = {}; }
        }
        if (current.accent_color === 'navy') current.accent_color = 'emerald';
        else if (current.accent_color === 'indigo') current.accent_color = 'violet';
        const currentClean = sanitizeUserPreferences(current, DEFAULT_USER_PREFERENCES, req.session.role).preferences;
        const { preferences, error } = sanitizeUserPreferences(req.body, currentClean, req.session.role);
        if (error) return res.status(400).json({ error });

        await db.runAsync(
            `INSERT INTO user_preferences (role, account_id, preferences_json, updated_at)
             VALUES (?, ?, ?, CURRENT_TIMESTAMP)
             ON CONFLICT(role, account_id) DO UPDATE SET
                preferences_json = excluded.preferences_json,
                updated_at = CURRENT_TIMESTAMP`,
            [req.session.role, req.session.userId, JSON.stringify(preferences)]
        );
        await logAudit(req, 'PREFERENCES_UPDATED', `Updated UI/portal preferences (${preferences.theme_mode}, ${preferences.accent_color}, ${preferences.ui_density})`);
        res.json({ message: 'Preferences saved.', preferences });
    } catch (err) {
        handleDbError(res, err, 'Failed to save preferences');
    }
};

exports.resetPreferences = async (req, res) => {
    try {
        await db.runAsync(
            'DELETE FROM user_preferences WHERE role = ? AND account_id = ?',
            [req.session.role, req.session.userId]
        );
        await logAudit(req, 'PREFERENCES_RESET', 'Reset user preferences to defaults');
        res.json({ message: 'Preferences reset to defaults.', preferences: { ...DEFAULT_USER_PREFERENCES } });
    } catch (err) {
        handleDbError(res, err, 'Failed to reset preferences');
    }
};

exports.updateOwnProfile = async (req, res) => {
    const name = cleanStr(req.body.name);
    const email = cleanStr(req.body.email).toLowerCase();
    const contact = cleanStr(req.body.contact || req.body.phone);

    if (!name) {
        return res.status(400).json({ error: 'Display name is required.' });
    }
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: 'Please enter a valid email address.' });
    }

    try {
        if (req.session.role === 'student') {
            await db.runAsync(
                'UPDATE students SET name = ?, email = ? WHERE id = ?',
                [name, email, req.session.userId]
            );
        } else {
            await db.runAsync(
                'UPDATE users SET name = ?, email = ?, contact = ?, phone = ? WHERE id = ?',
                [name, email, contact, contact, req.session.userId]
            );
        }
        req.session.username = name;
        const currentIdent = String(req.session.accountIdentifier || '');
        const suffixMatch = /\(([^)]+)\)$/.exec(currentIdent);
        req.session.accountIdentifier = suffixMatch ? `${name} (${suffixMatch[1]})` : name;
        req.session.save(async () => {
            await logAudit(req, 'PROFILE_UPDATED', `Updated own profile details (${req.session.role})`);
            res.json({
                message: 'Profile updated successfully.',
                profile: { name, email, contact }
            });
        });
    } catch (err) {
        handleDbError(res, err, 'Failed to update profile');
    }
};

exports.changePassword = async (req, res) => {
    const currentPassword = String(req.body.current_password || '');
    const newPassword = String(req.body.new_password || '');
    const confirmPassword = String(req.body.confirm_password || '');

    if (!currentPassword || !newPassword) {
        return res.status(400).json({ error: 'Current and new passwords are required.' });
    }
    if (newPassword.length < 6) {
        return res.status(400).json({ error: 'New password must be at least 6 characters long.' });
    }
    if (confirmPassword && newPassword !== confirmPassword) {
        return res.status(400).json({ error: 'New passwords do not match.' });
    }

    try {
        const table = req.session.role === 'student' ? 'students' : 'users';
        const user = await db.getAsync(`SELECT id, password FROM ${table} WHERE id = ?`, [req.session.userId]);
        if (!user) return res.status(404).json({ error: 'User not found.' });

        const match = await bcrypt.compare(currentPassword, user.password);
        if (!match) return res.status(401).json({ error: 'Current password is incorrect.' });

        const hash = await bcrypt.hash(newPassword, SALT_ROUNDS);
        await db.runAsync(`UPDATE ${table} SET password = ? WHERE id = ?`, [hash, req.session.userId]);
        await logAudit(req, 'PASSWORD_CHANGE', 'Updated account password');
        res.json({ message: 'Password updated successfully.' });
    } catch (err) {
        handleDbError(res, err, 'Failed to update password');
    }
};

async function findAccountByEmailAndRole(email, role) {
    if (role === 'student') {
        return db.getAsync(
            'SELECT id, roll_no AS identifier, name, email FROM students WHERE LOWER(email) = ?',
            [email]
        );
    }
    return db.getAsync(
        'SELECT id, username AS identifier, name, email FROM users WHERE LOWER(email) = ? AND role = ?',
        [email, role]
    );
}

async function sendOtpEmail(email, name, otp, expiryMinutes) {
    const transporter = createTransporter();
    if (!transporter) return;
    await transporter.sendMail({
        from: process.env.EMAIL_USER,
        to: email,
        subject: 'EHMS Password Reset OTP',
        html: `<div style="font-family: Arial, sans-serif; line-height: 1.6; color: #1f2937; max-width: 560px;">
            <h2 style="color: #047857; margin-bottom: 8px;">Password Reset Verification</h2>
            <p>Dear <strong>${escapeHtml(name || 'User')}</strong>,</p>
            <p>Use the 6-digit One-Time Password (OTP) below to reset your Exam Hall Management System password:</p>
            <div style="background:#f1f5f9;border:1px solid #cbd5e1;border-radius:10px;padding:16px;text-align:center;margin:16px 0;">
                <span style="font-size:28px;font-weight:bold;letter-spacing:6px;color:#047857;">${escapeHtml(otp)}</span>
            </div>
            <p>This OTP expires in <strong>${expiryMinutes} minutes</strong> and can only be used once. If you did not request a password reset, you can safely ignore this email.</p>
        </div>`
    });
}

async function verifyActiveOtpRecord(email, role, otp) {
    const record = await db.getAsync(
        `SELECT * FROM password_resets
         WHERE LOWER(email) = ? AND role = ? AND used = 0
         ORDER BY id DESC LIMIT 1`,
        [email, role]
    );
    if (!record) {
        return { ok: false, status: 400, error: 'Invalid or expired OTP.' };
    }
    if (Date.now() > Number(record.expires_at)) {
        await db.runAsync('UPDATE password_resets SET used = 1 WHERE id = ?', [record.id]);
        return { ok: false, status: 400, error: 'OTP has expired. Please request a new one.' };
    }
    if (Number(record.attempts) >= Number(record.max_attempts)) {
        await db.runAsync('UPDATE password_resets SET used = 1 WHERE id = ?', [record.id]);
        return { ok: false, status: 429, error: 'Too many failed OTP attempts. Please request a new OTP.' };
    }

    const match = await bcrypt.compare(otp, record.otp_hash);
    if (!match) {
        const nextAttempts = Number(record.attempts) + 1;
        const exhausted = nextAttempts >= Number(record.max_attempts);
        await db.runAsync(
            'UPDATE password_resets SET attempts = ?, used = ? WHERE id = ?',
            [nextAttempts, exhausted ? 1 : 0, record.id]
        );
        const remaining = Number(record.max_attempts) - nextAttempts;
        return {
            ok: false,
            status: exhausted ? 429 : 400,
            error: exhausted
                ? 'Too many failed OTP attempts. Please request a new OTP.'
                : `Invalid OTP. ${remaining} attempt(s) remaining.`
        };
    }

    return { ok: true, record };
}

exports.forgotPassword = async (req, res) => {
    const email = cleanStr(req.body.email).toLowerCase();
    const role = cleanStr(req.body.role || 'student');
    const genericResponse = {
        message: 'If an account with that email exists for the selected role, a 6-digit OTP has been sent.'
    };

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    if (!['student', 'invigilator', 'admin'].includes(role)) {
        return res.status(400).json({ error: 'Please select a valid role.' });
    }

    try {
        const account = await findAccountByEmailAndRole(email, role);
        if (account) {
            const otp = crypto.randomInt(100000, 1000000).toString();
            const otpHash = await bcrypt.hash(otp, SALT_ROUNDS);
            const expiresAt = Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000;

            await db.runAsync(
                'UPDATE password_resets SET used = 1 WHERE role = ? AND account_id = ? AND used = 0',
                [role, account.id]
            );
            await db.runAsync(
                `INSERT INTO password_resets (role, account_id, email, otp_hash, expires_at, attempts, max_attempts, used)
                 VALUES (?, ?, ?, ?, ?, 0, 5, 0)`,
                [role, account.id, email, otpHash, expiresAt]
            );

            await logAudit(
                { userId: account.id, identifier: account.identifier, role, ip: req.ip },
                'PASSWORD_RESET_REQUESTED',
                `OTP generated for ${role} password recovery`
            );

            // Send OTP via Nodemailer without exposing email registration status on error
            sendOtpEmail(account.email, account.name, otp, OTP_EXPIRY_MINUTES).catch((err) => {
                console.error('Failed to send OTP email:', err.message);
            });
        }
        res.json(genericResponse);
    } catch (err) {
        handleDbError(res, err, 'Failed to process forgot-password request');
    }
};

exports.verifyOtp = async (req, res) => {
    const email = cleanStr(req.body.email).toLowerCase();
    const role = cleanStr(req.body.role || 'student');
    const otp = cleanStr(req.body.otp);

    if (!email || !otp || !['student', 'invigilator', 'admin'].includes(role)) {
        return res.status(400).json({ error: 'Email, role, and 6-digit OTP are required.' });
    }

    try {
        const check = await verifyActiveOtpRecord(email, role, otp);
        if (!check.ok) {
            await logAudit({ identifier: email, role, ip: req.ip }, 'OTP_VERIFY_FAILED', `Failed OTP verification attempt (${role})`);
            return res.status(check.status).json({ valid: false, error: check.error });
        }
        res.json({ valid: true, message: 'OTP verified. Enter your new password below.' });
    } catch (err) {
        handleDbError(res, err, 'Failed to verify OTP');
    }
};

exports.resetPassword = async (req, res) => {
    const email = cleanStr(req.body.email).toLowerCase();
    const role = cleanStr(req.body.role || 'student');
    const otp = cleanStr(req.body.otp);
    const newPassword = String(req.body.new_password || '');
    const confirmPassword = String(req.body.confirm_password || '');

    if (!email || !otp || !newPassword || !['student', 'invigilator', 'admin'].includes(role)) {
        return res.status(400).json({ error: 'Email, role, OTP, and new password are required.' });
    }
    if (newPassword.length < 6) {
        return res.status(400).json({ error: 'New password must be at least 6 characters long.' });
    }
    if (confirmPassword && newPassword !== confirmPassword) {
        return res.status(400).json({ error: 'Passwords do not match.' });
    }

    try {
        const check = await verifyActiveOtpRecord(email, role, otp);
        if (!check.ok) {
            await logAudit({ identifier: email, role, ip: req.ip }, 'PASSWORD_RESET_FAILED', `Failed OTP reset attempt (${role})`);
            return res.status(check.status).json({ error: check.error });
        }

        const consumeRes = await db.runAsync(
            'UPDATE password_resets SET used = 1 WHERE id = ? AND used = 0',
            [check.record.id]
        );
        if (consumeRes.changes === 0) {
            return res.status(400).json({ error: 'This OTP has already been used.' });
        }

        const newHash = await bcrypt.hash(newPassword, SALT_ROUNDS);
        const table = role === 'student' ? 'students' : 'users';
        await db.runAsync(`UPDATE ${table} SET password = ? WHERE id = ?`, [newHash, check.record.account_id]);

        const account = await findAccountByEmailAndRole(email, role);
        const resetIdent = account?.name && account?.identifier
            ? `${account.name} (${account.identifier})`
            : (account?.identifier || email);
        await logAudit(
            { userId: check.record.account_id, identifier: resetIdent, role, ip: req.ip },
            'PASSWORD_RESET_SUCCESS',
            `Password reset completed via OTP (${role})`
        );

        res.json({ message: 'Password reset successfully. You can now sign in with your new password.' });
    } catch (err) {
        handleDbError(res, err, 'Failed to reset password');
    }
};

/* ===========================
   DASHBOARD STATS
   =========================== */

exports.getStats = async (req, res) => {
    try {
        const [students, exams, halls, invigilators, seating, pendingQueries, results, notices, pendingSwaps, dutyCheckins] = await Promise.all([
            db.getAsync('SELECT COUNT(*) AS count FROM students'),
            db.getAsync('SELECT COUNT(*) AS count FROM exams'),
            db.getAsync('SELECT COUNT(*) AS count, COALESCE(SUM(capacity), 0) AS total_capacity FROM halls'),
            db.getAsync("SELECT COUNT(*) AS count FROM users WHERE role = 'invigilator'"),
            db.getAsync('SELECT COUNT(*) AS count FROM seating'),
            db.getAsync("SELECT COUNT(*) AS count FROM queries WHERE status = 'Pending'"),
            db.getAsync('SELECT COUNT(*) AS count FROM results'),
            db.getAsync('SELECT COUNT(*) AS count FROM notices'),
            db.getAsync("SELECT COUNT(*) AS count FROM duty_swaps WHERE status = 'Pending'"),
            db.getAsync("SELECT COUNT(*) AS total_duties, SUM(CASE WHEN COALESCE(checkin_status, 'Pending') = 'Reported' THEN 1 ELSE 0 END) AS reported_duties FROM assignments")
        ]);

        res.json({
            students: students.count,
            exams: exams.count,
            halls: halls.count,
            total_capacity: halls.total_capacity,
            invigilators: invigilators.count,
            seating_allocations: seating.count,
            pending_queries: pendingQueries.count,
            results: results.count,
            active_notices: notices.count,
            pending_swaps: pendingSwaps.count,
            total_duties: Number(dutyCheckins?.total_duties || 0),
            reported_duties: Number(dutyCheckins?.reported_duties || 0)
        });
    } catch (err) {
        handleDbError(res, err, 'Failed to load dashboard stats');
    }
};

/* ===========================
   EXAM MANAGEMENT
   =========================== */

async function findExamScheduleConflict(candidateExam, excludeId = null) {
    const sameDateExams = await db.allAsync('SELECT * FROM exams WHERE exam_date = ?', [candidateExam.exam_date]);
    for (const other of sameDateExams) {
        if (excludeId && Number(other.id) === Number(excludeId)) continue;
        if (!isTimeOverlap(candidateExam, other)) continue;
        if (isEligibilityOverlap(candidateExam, other)) {
            return other;
        }
    }
    return null;
}

exports.getExams = async (req, res) => {
    try {
        const search = cleanStr(req.query.search).toLowerCase();
        const params = [];
        let whereSql = 'WHERE 1=1';
        if (search) {
            whereSql += ' AND (LOWER(e.subject_name) LIKE ? OR LOWER(e.subject_code) LIKE ? OR LOWER(e.target_departments) LIKE ? OR e.exam_date LIKE ?)';
            const like = `%${search}%`;
            params.push(like, like, like, like);
        }

        const result = await queryPaginatedList({
            selectSql: `SELECT e.*,
                (SELECT COUNT(*) FROM seating s WHERE s.exam_id = e.id) AS seated_count,
                (SELECT COUNT(*) FROM assignments a WHERE a.exam_id = e.id) AS assigned_halls_count
                FROM exams e`,
            countSql: 'SELECT COUNT(*) AS total FROM exams e',
            whereSql,
            orderSql: 'ORDER BY e.exam_date ASC, e.start_time ASC',
            params,
            query: req.query
        });
        res.json(result);
    } catch (err) {
        handleDbError(res, err, 'Failed to fetch exams');
    }
};

exports.addExam = async (req, res) => {
    const subjectCode = cleanStr(req.body.subject_code).toUpperCase();
    const subjectName = cleanStr(req.body.subject_name).toUpperCase();
    const examDate = cleanStr(req.body.exam_date);
    const startTime = cleanStr(req.body.start_time);
    const endTime = cleanStr(req.body.end_time);
    const targetDepartments = formatTargetList(req.body.target_departments);
    const targetYear = formatTargetList(req.body.target_year);
    const targetSection = formatTargetList(req.body.target_section);

    if (!subjectName || !isValidDate(examDate) || !isValidTime(startTime) || !isValidTime(endTime)) {
        return res.status(400).json({ error: 'Valid subject name, date (YYYY-MM-DD), start time, and end time are required.' });
    }
    if (startTime >= endTime) {
        return res.status(400).json({ error: 'End time must be after start time.' });
    }

    try {
        const conflict = await findExamScheduleConflict({
            exam_date: examDate,
            start_time: startTime,
            end_time: endTime,
            target_departments: targetDepartments,
            target_year: targetYear,
            target_section: targetSection
        });
        if (conflict) {
            return res.status(409).json({
                error: `Schedule conflict with "${conflict.subject_name}" (${conflict.exam_date} ${conflict.start_time}–${conflict.end_time}). Overlapping student groups cannot have two exams at the same time.`
            });
        }

        const result = await db.runAsync(
            `INSERT INTO exams (subject_code, subject_name, exam_date, start_time, end_time, target_departments, target_year, target_section)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [subjectCode, subjectName, examDate, startTime, endTime, targetDepartments, targetYear, targetSection]
        );
        await logAudit(req, 'EXAM_CREATED', `Created exam "${subjectName}" (${subjectCode || '-'}) on ${examDate} ${startTime}-${endTime}`);
        res.status(201).json({ id: result.lastID, message: 'Exam added successfully.' });
    } catch (err) {
        handleDbError(res, err, 'Failed to add exam');
    }
};

exports.updateExam = async (req, res) => {
    const id = req.params.id;
    const subjectCode = cleanStr(req.body.subject_code).toUpperCase();
    const subjectName = cleanStr(req.body.subject_name).toUpperCase();
    const examDate = cleanStr(req.body.exam_date);
    const startTime = cleanStr(req.body.start_time);
    const endTime = cleanStr(req.body.end_time);
    const targetDepartments = formatTargetList(req.body.target_departments);
    const targetYear = formatTargetList(req.body.target_year);
    const targetSection = formatTargetList(req.body.target_section);

    if (!subjectName || !isValidDate(examDate) || !isValidTime(startTime) || !isValidTime(endTime)) {
        return res.status(400).json({ error: 'Valid subject name, date, start time, and end time are required.' });
    }
    if (startTime >= endTime) {
        return res.status(400).json({ error: 'End time must be after start time.' });
    }

    try {
        const conflict = await findExamScheduleConflict({
            exam_date: examDate,
            start_time: startTime,
            end_time: endTime,
            target_departments: targetDepartments,
            target_year: targetYear,
            target_section: targetSection
        }, id);
        if (conflict) {
            return res.status(409).json({
                error: `Schedule conflict with "${conflict.subject_name}" (${conflict.exam_date} ${conflict.start_time}–${conflict.end_time}). Overlapping student groups cannot have two exams at the same time.`
            });
        }

        const result = await db.runAsync(
            `UPDATE exams
             SET subject_code = ?, subject_name = ?, exam_date = ?, start_time = ?, end_time = ?,
                 target_departments = ?, target_year = ?, target_section = ?
             WHERE id = ?`,
            [subjectCode, subjectName, examDate, startTime, endTime, targetDepartments, targetYear, targetSection, id]
        );
        if (result.changes === 0) return res.status(404).json({ error: 'Exam not found.' });
        await logAudit(req, 'EXAM_UPDATED', `Updated exam #${id}: "${subjectName}" (${examDate} ${startTime}-${endTime})`);
        res.json({ message: 'Exam updated successfully.' });
    } catch (err) {
        handleDbError(res, err, 'Failed to update exam');
    }
};

exports.deleteExam = async (req, res) => {
    const id = req.params.id;
    try {
        const existing = await db.getAsync('SELECT subject_name, exam_date FROM exams WHERE id = ?', [id]);
        if (!existing) return res.status(404).json({ error: 'Exam not found.' });

        await db.runAsync('BEGIN TRANSACTION');
        await db.runAsync('DELETE FROM duty_swaps WHERE assignment_id IN (SELECT id FROM assignments WHERE exam_id = ?)', [id]);
        await db.runAsync('DELETE FROM seating WHERE exam_id = ?', [id]);
        await db.runAsync('DELETE FROM assignments WHERE exam_id = ?', [id]);
        await db.runAsync('DELETE FROM results WHERE exam_id = ?', [id]);
        await db.runAsync('DELETE FROM exams WHERE id = ?', [id]);
        await db.runAsync('COMMIT');
        await logAudit(req, 'EXAM_DELETED', `Deleted exam #${id}: "${existing.subject_name}" (${existing.exam_date})`);
        res.json({ message: 'Exam deleted successfully.' });
    } catch (err) {
        await db.runAsync('ROLLBACK').catch(() => {});
        handleDbError(res, err, 'Failed to delete exam');
    }
};

/* ===========================
   HALL MANAGEMENT
   =========================== */

function parseOptionalGridDim(value) {
    if (value === undefined || value === null || String(value).trim() === '') return null;
    const num = Number(value);
    return Number.isInteger(num) && num > 0 ? num : NaN;
}

exports.getHalls = async (req, res) => {
    try {
        const search = cleanStr(req.query.search).toLowerCase();
        const params = [];
        let whereSql = 'WHERE 1=1';
        if (search) {
            whereSql += ' AND (LOWER(hall_name) LIKE ? OR LOWER(location) LIKE ?)';
            const like = `%${search}%`;
            params.push(like, like);
        }
        const result = await queryPaginatedList({
            selectSql: 'SELECT * FROM halls',
            countSql: 'SELECT COUNT(*) AS total FROM halls',
            whereSql,
            orderSql: 'ORDER BY hall_name ASC',
            params,
            query: req.query,
            transformRow: (h) => {
                const dims = computeHallDimensions(h);
                return { ...h, effective_rows: dims.rows, effective_cols: dims.cols };
            }
        });
        res.json(result);
    } catch (err) {
        handleDbError(res, err, 'Failed to fetch halls');
    }
};

exports.addHall = (req, res) => {
    const hallName = cleanStr(req.body.hall_name);
    const capacity = Number(req.body.capacity);
    const location = cleanStr(req.body.location);
    const rows = parseOptionalGridDim(req.body.rows);
    const cols = parseOptionalGridDim(req.body.cols);

    if (!hallName || !isPositiveInt(capacity)) {
        return res.status(400).json({ error: 'Hall name and a positive integer capacity are required.' });
    }
    if (Number.isNaN(rows) || Number.isNaN(cols)) {
        return res.status(400).json({ error: 'Rows and columns must be positive whole numbers.' });
    }
    if (rows && cols && rows * cols < capacity) {
        return res.status(400).json({ error: `Grid size (${rows} x ${cols} = ${rows * cols}) is smaller than capacity (${capacity}).` });
    }

    db.run(
        'INSERT INTO halls (hall_name, capacity, location, rows, cols) VALUES (?, ?, ?, ?, ?)',
        [hallName, capacity, location, rows, cols],
        async function (err) {
            if (err) {
                if (err.message.includes('UNIQUE')) {
                    return res.status(409).json({ error: 'A hall with this name already exists.' });
                }
                return handleDbError(res, err, 'Failed to add hall');
            }
            await logAudit(req, 'HALL_CREATED', `Created hall "${hallName}" (capacity: ${capacity})`);
            res.status(201).json({ id: this.lastID, message: 'Hall added successfully.' });
        }
    );
};

exports.updateHall = (req, res) => {
    const id = req.params.id;
    const hallName = cleanStr(req.body.hall_name);
    const capacity = Number(req.body.capacity);
    const location = cleanStr(req.body.location);
    const rows = parseOptionalGridDim(req.body.rows);
    const cols = parseOptionalGridDim(req.body.cols);

    if (!hallName || !isPositiveInt(capacity)) {
        return res.status(400).json({ error: 'Hall name and a positive integer capacity are required.' });
    }
    if (Number.isNaN(rows) || Number.isNaN(cols)) {
        return res.status(400).json({ error: 'Rows and columns must be positive whole numbers.' });
    }
    if (rows && cols && rows * cols < capacity) {
        return res.status(400).json({ error: `Grid size (${rows} x ${cols} = ${rows * cols}) is smaller than capacity (${capacity}).` });
    }

    db.run(
        'UPDATE halls SET hall_name = ?, capacity = ?, location = ?, rows = ?, cols = ? WHERE id = ?',
        [hallName, capacity, location, rows, cols, id],
        async function (err) {
            if (err) {
                if (err.message.includes('UNIQUE')) {
                    return res.status(409).json({ error: 'A hall with this name already exists.' });
                }
                return handleDbError(res, err, 'Failed to update hall');
            }
            if (this.changes === 0) return res.status(404).json({ error: 'Hall not found.' });
            await logAudit(req, 'HALL_UPDATED', `Updated hall #${id}: "${hallName}" (capacity: ${capacity})`);
            res.json({ message: 'Hall updated successfully.' });
        }
    );
};

exports.deleteHall = async (req, res) => {
    const id = req.params.id;
    try {
        const existing = await db.getAsync('SELECT hall_name FROM halls WHERE id = ?', [id]);
        if (!existing) return res.status(404).json({ error: 'Hall not found.' });

        await db.runAsync('BEGIN TRANSACTION');
        await db.runAsync('DELETE FROM duty_swaps WHERE assignment_id IN (SELECT id FROM assignments WHERE hall_id = ?)', [id]);
        await db.runAsync('DELETE FROM seating WHERE hall_id = ?', [id]);
        await db.runAsync('DELETE FROM assignments WHERE hall_id = ?', [id]);
        await db.runAsync('DELETE FROM halls WHERE id = ?', [id]);
        await db.runAsync('COMMIT');
        await logAudit(req, 'HALL_DELETED', `Deleted hall #${id}: "${existing.hall_name}"`);
        res.json({ message: 'Hall deleted successfully.' });
    } catch (err) {
        await db.runAsync('ROLLBACK').catch(() => {});
        handleDbError(res, err, 'Failed to delete hall');
    }
};

/* ===========================
   STUDENT MANAGEMENT
   =========================== */

exports.getStudents = async (req, res) => {
    try {
        const search = cleanStr(req.query.search).toLowerCase();
        const dept = cleanStr(req.query.department).toUpperCase();
        const params = [];
        let whereSql = 'WHERE 1=1';

        if (search) {
            whereSql += ' AND (LOWER(roll_no) LIKE ? OR LOWER(name) LIKE ? OR LOWER(department) LIKE ? OR LOWER(email) LIKE ?)';
            const like = `%${search}%`;
            params.push(like, like, like, like);
        }
        if (dept) {
            whereSql += ' AND UPPER(department) = ?';
            params.push(dept);
        }

        const result = await queryPaginatedList({
            selectSql: 'SELECT id, roll_no, name, father_name, department, section, year_semester, email, photo_path, signature_path FROM students',
            countSql: 'SELECT COUNT(*) AS total FROM students',
            whereSql,
            orderSql: 'ORDER BY roll_no ASC',
            params,
            query: req.query
        });
        res.json(result);
    } catch (err) {
        handleDbError(res, err, 'Failed to fetch students');
    }
};

exports.addStudent = (req, res) => {
    const rollNo = cleanStr(req.body.roll_no).toUpperCase();
    const name = cleanStr(req.body.name);
    const fatherName = cleanStr(req.body.father_name);
    const department = cleanStr(req.body.department).toUpperCase();
    const section = cleanStr(req.body.section || 'A').toUpperCase();
    const email = cleanStr(req.body.email).toLowerCase();
    const yearSemester = cleanStr(req.body.year_semester);
    const initialPassword = cleanStr(req.body.password) || rollNo;

    if (!rollNo || !name || !department) {
        return res.status(400).json({ error: 'Roll Number, Name, and Department are required.' });
    }

    bcrypt.hash(initialPassword, SALT_ROUNDS, (hashErr, hash) => {
        if (hashErr) return res.status(500).json({ error: 'Encryption error.' });
        db.run(
            `INSERT INTO students (roll_no, name, father_name, department, section, email, year_semester, password)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [rollNo, name, fatherName, department, section, email, yearSemester, hash],
            async function (err) {
                if (err) {
                    if (err.message.includes('UNIQUE')) {
                        return res.status(409).json({ error: 'A student with this Roll Number already exists.' });
                    }
                    return handleDbError(res, err, 'Failed to add student');
                }
                await logAudit(req, 'STUDENT_CREATED', `Added student ${name} (${rollNo}, ${department})`);
                res.status(201).json({ id: this.lastID, message: 'Student added successfully. Default password is their Roll No.' });
            }
        );
    });
};

exports.updateStudent = (req, res) => {
    const id = req.params.id;
    const rollNo = cleanStr(req.body.roll_no).toUpperCase();
    const name = cleanStr(req.body.name);
    const fatherName = cleanStr(req.body.father_name);
    const department = cleanStr(req.body.department).toUpperCase();
    const section = cleanStr(req.body.section || 'A').toUpperCase();
    const email = cleanStr(req.body.email).toLowerCase();
    const yearSemester = cleanStr(req.body.year_semester);

    if (!rollNo || !name || !department) {
        return res.status(400).json({ error: 'Roll Number, Name, and Department are required.' });
    }

    db.run(
        `UPDATE students
         SET roll_no = ?, name = ?, father_name = ?, department = ?, section = ?, email = ?, year_semester = ?
         WHERE id = ?`,
        [rollNo, name, fatherName, department, section, email, yearSemester, id],
        async function (err) {
            if (err) {
                if (err.message.includes('UNIQUE')) {
                    return res.status(409).json({ error: 'Another student already uses this Roll Number.' });
                }
                return handleDbError(res, err, 'Failed to update student');
            }
            if (this.changes === 0) return res.status(404).json({ error: 'Student not found.' });
            await logAudit(req, 'STUDENT_UPDATED', `Updated student #${id}: ${name} (${rollNo})`);
            res.json({ message: 'Student updated successfully.' });
        }
    );
};

exports.bulkImportStudents = async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'Please upload an Excel or CSV file.' });

    const tempPath = req.file.path;
    try {
        const workbook = xlsx.readFile(tempPath);
        const sheetName = workbook.SheetNames[0];
        if (!sheetName) {
            return res.status(400).json({ error: 'The uploaded spreadsheet has no sheets.' });
        }

        const rawRows = xlsx.utils.sheet_to_json(workbook.Sheets[sheetName]);
        const normalizedRows = [];

        for (const s of rawRows) {
            const n = {};
            Object.keys(s).forEach((k) => {
                n[k.toLowerCase().replace(/[\s._-]/g, '')] = s[k];
            });
            const roll = cleanStr(n.rollno || n.rollnumber || n.id).toUpperCase();
            const name = cleanStr(n.name || n.studentname);
            if (!roll || !name) continue;

            normalizedRows.push({
                roll,
                name,
                fatherName: cleanStr(n.fathername),
                dept: cleanStr(n.dept || n.department || n.branch || 'N/A').toUpperCase(),
                section: cleanStr(n.section || 'A').toUpperCase(),
                year: cleanStr(n.year || n.yearsemester || n.semester),
                email: cleanStr(n.email).toLowerCase()
            });
        }

        if (normalizedRows.length === 0) {
            return res.status(400).json({ error: 'No valid student rows found. Ensure columns include Roll No and Name.' });
        }

        // Hash default passwords (roll number) BEFORE starting the transaction
        const existingRows = await db.allAsync('SELECT roll_no FROM students');
        const existingRolls = new Set(existingRows.map((r) => r.roll_no));

        for (const row of normalizedRows) {
            if (!existingRolls.has(row.roll)) {
                row.passwordHash = await bcrypt.hash(row.roll, SALT_ROUNDS);
            } else {
                // Preserved on conflict; value won't overwrite existing password
                row.passwordHash = '';
            }
        }

        await db.runAsync('BEGIN TRANSACTION');
        const upsertSql = `
            INSERT INTO students (roll_no, name, father_name, department, section, year_semester, email, password)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(roll_no) DO UPDATE SET
                name = excluded.name,
                father_name = CASE WHEN excluded.father_name != '' THEN excluded.father_name ELSE students.father_name END,
                department = excluded.department,
                section = excluded.section,
                year_semester = CASE WHEN excluded.year_semester != '' THEN excluded.year_semester ELSE students.year_semester END,
                email = CASE WHEN excluded.email != '' THEN excluded.email ELSE students.email END
        `;

        for (const row of normalizedRows) {
            await db.runAsync(upsertSql, [
                row.roll,
                row.name,
                row.fatherName,
                row.dept,
                row.section,
                row.year,
                row.email,
                row.passwordHash
            ]);
        }

        await db.runAsync('COMMIT');
        await logAudit(req, 'STUDENTS_BULK_IMPORTED', `Bulk imported ${normalizedRows.length} student record(s)`);
        res.json({
            message: `Successfully imported ${normalizedRows.length} student(s). New students can log in with their Roll No as default password.`
        });
    } catch (err) {
        await db.runAsync('ROLLBACK').catch(() => {});
        handleDbError(res, err, 'Failed to import students');
    } finally {
        if (fs.existsSync(tempPath)) {
            try { fs.unlinkSync(tempPath); } catch (_) {}
        }
    }
};

exports.deleteStudent = async (req, res) => {
    const id = req.params.id;
    try {
        const student = await db.getAsync('SELECT roll_no, name, photo_path, signature_path FROM students WHERE id = ?', [id]);
        if (!student) return res.status(404).json({ error: 'Student not found.' });

        await db.runAsync('BEGIN TRANSACTION');
        await db.runAsync('DELETE FROM seating WHERE student_id = ?', [id]);
        await db.runAsync('DELETE FROM results WHERE student_id = ?', [id]);
        await db.runAsync('DELETE FROM queries WHERE student_id = ?', [id]);
        await db.runAsync("DELETE FROM user_preferences WHERE role = 'student' AND account_id = ?", [id]);
        await db.runAsync('DELETE FROM students WHERE id = ?', [id]);
        await db.runAsync('COMMIT');

        safeUnlinkUpload(student.photo_path);
        safeUnlinkUpload(student.signature_path);
        await logAudit(req, 'STUDENT_DELETED', `Deleted student #${id}: ${student.name} (${student.roll_no})`);
        res.json({ message: 'Student deleted successfully.' });
    } catch (err) {
        await db.runAsync('ROLLBACK').catch(() => {});
        handleDbError(res, err, 'Failed to delete student');
    }
};

/* ===========================
   MEDIA UPLOADS
   =========================== */

exports.uploadPhoto = async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No photo file uploaded.' });
    const filePath = `/uploads/photos/${req.file.filename}`;
    try {
        const existing = await db.getAsync('SELECT photo_path FROM students WHERE id = ?', [req.session.userId]);
        if (!existing) {
            safeUnlinkUpload(filePath);
            return res.status(404).json({ error: 'Student record not found.' });
        }
        await db.runAsync('UPDATE students SET photo_path = ? WHERE id = ?', [filePath, req.session.userId]);
        safeUnlinkUpload(existing.photo_path);
        await logAudit(req, 'PHOTO_UPLOADED', 'Uploaded student passport photo');
        res.json({ message: 'Photo uploaded successfully.', path: filePath });
    } catch (err) {
        safeUnlinkUpload(filePath);
        handleDbError(res, err, 'Photo upload failed');
    }
};

exports.uploadSignature = async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No signature file uploaded.' });
    const filePath = `/uploads/signatures/${req.file.filename}`;
    try {
        const existing = await db.getAsync('SELECT signature_path FROM students WHERE id = ?', [req.session.userId]);
        if (!existing) {
            safeUnlinkUpload(filePath);
            return res.status(404).json({ error: 'Student record not found.' });
        }
        await db.runAsync('UPDATE students SET signature_path = ? WHERE id = ?', [filePath, req.session.userId]);
        safeUnlinkUpload(existing.signature_path);
        await logAudit(req, 'SIGNATURE_UPLOADED', 'Uploaded student digital signature');
        res.json({ message: 'Signature uploaded successfully.', path: filePath });
    } catch (err) {
        safeUnlinkUpload(filePath);
        handleDbError(res, err, 'Signature upload failed');
    }
};

/* ===========================
   INVIGILATOR MANAGEMENT
   =========================== */

exports.getInvigilators = async (req, res) => {
    try {
        const search = cleanStr(req.query.search).toLowerCase();
        const params = [];
        let whereSql = "WHERE role = 'invigilator'";
        if (search) {
            whereSql += ' AND (LOWER(username) LIKE ? OR LOWER(name) LIKE ? OR LOWER(department) LIKE ? OR LOWER(email) LIKE ?)';
            const like = `%${search}%`;
            params.push(like, like, like, like);
        }

        const result = await queryPaginatedList({
            selectSql: 'SELECT id, username, name, department, email, contact, phone FROM users',
            countSql: 'SELECT COUNT(*) AS total FROM users',
            whereSql,
            orderSql: 'ORDER BY name ASC, username ASC',
            params,
            query: req.query
        });
        res.json(result);
    } catch (err) {
        handleDbError(res, err, 'Failed to fetch invigilators');
    }
};

exports.addInvigilator = (req, res) => {
    const username = cleanStr(req.body.username).toUpperCase();
    const name = cleanStr(req.body.name) || username;
    const department = cleanStr(req.body.department).toUpperCase();
    const email = cleanStr(req.body.email).toLowerCase();
    const contact = cleanStr(req.body.contact || req.body.phone);
    const plainPassword = cleanStr(req.body.password) || 'invigilator123';

    if (!username || !name || !department) {
        return res.status(400).json({ error: 'Username/Employee ID, Name, and Department are required.' });
    }
    if (plainPassword.length < 6) {
        return res.status(400).json({ error: 'Password must be at least 6 characters long.' });
    }

    bcrypt.hash(plainPassword, SALT_ROUNDS, (hashErr, hash) => {
        if (hashErr) return res.status(500).json({ error: 'Encryption error.' });
        db.run(
            `INSERT INTO users (username, password, role, name, department, email, contact, phone, employee_id)
             VALUES (?, ?, 'invigilator', ?, ?, ?, ?, ?, ?)`,
            [username, hash, name, department, email, contact, contact, username],
            async function (err) {
                if (err) {
                    if (err.message.includes('UNIQUE')) {
                        return res.status(409).json({ error: 'An invigilator with this username already exists.' });
                    }
                    return handleDbError(res, err, 'Failed to add invigilator');
                }
                await logAudit(req, 'INVIGILATOR_CREATED', `Added invigilator ${name} (${username}, ${department})`);
                res.status(201).json({
                    id: this.lastID,
                    message: req.body.password
                        ? 'Invigilator added successfully.'
                        : 'Invigilator added successfully. Default password is "invigilator123".'
                });
            }
        );
    });
};

exports.updateInvigilator = (req, res) => {
    const id = req.params.id;
    const username = cleanStr(req.body.username).toUpperCase();
    const name = cleanStr(req.body.name);
    const department = cleanStr(req.body.department).toUpperCase();
    const email = cleanStr(req.body.email).toLowerCase();
    const contact = cleanStr(req.body.contact || req.body.phone);

    if (!username || !name || !department) {
        return res.status(400).json({ error: 'Username, Name, and Department are required.' });
    }

    db.run(
        `UPDATE users
         SET username = ?, name = ?, department = ?, email = ?, contact = ?, phone = ?
         WHERE id = ? AND role = 'invigilator'`,
        [username, name, department, email, contact, contact, id],
        async function (err) {
            if (err) {
                if (err.message.includes('UNIQUE')) {
                    return res.status(409).json({ error: 'Another user already uses this username.' });
                }
                return handleDbError(res, err, 'Failed to update invigilator');
            }
            if (this.changes === 0) return res.status(404).json({ error: 'Invigilator not found.' });
            await logAudit(req, 'INVIGILATOR_UPDATED', `Updated invigilator #${id}: ${name} (${username})`);
            res.json({ message: 'Invigilator updated successfully.' });
        }
    );
};

exports.deleteInvigilator = async (req, res) => {
    const id = req.params.id;
    try {
        const existing = await db.getAsync("SELECT username, name FROM users WHERE id = ? AND role = 'invigilator'", [id]);
        if (!existing) return res.status(404).json({ error: 'Invigilator not found.' });

        await db.runAsync('BEGIN TRANSACTION');
        await db.runAsync(
            'DELETE FROM duty_swaps WHERE requester_id = ? OR assignment_id IN (SELECT id FROM assignments WHERE invigilator_id = ?)',
            [id, id]
        );
        await db.runAsync('UPDATE duty_swaps SET suggested_invigilator_id = NULL WHERE suggested_invigilator_id = ?', [id]);
        await db.runAsync('UPDATE duty_swaps SET assigned_invigilator_id = NULL WHERE assigned_invigilator_id = ?', [id]);
        await db.runAsync('DELETE FROM assignments WHERE invigilator_id = ?', [id]);
        await db.runAsync("DELETE FROM user_preferences WHERE role = 'invigilator' AND account_id = ?", [id]);
        await db.runAsync("DELETE FROM users WHERE id = ? AND role = 'invigilator'", [id]);
        await db.runAsync('COMMIT');
        await logAudit(req, 'INVIGILATOR_DELETED', `Deleted invigilator #${id}: ${existing.name || existing.username}`);
        res.json({ message: 'Invigilator deleted successfully.' });
    } catch (err) {
        await db.runAsync('ROLLBACK').catch(() => {});
        handleDbError(res, err, 'Failed to delete invigilator');
    }
};

/* ===========================
   ASSIGNMENTS
   =========================== */

exports.getAssignments = (req, res) => {
    let sql = `
        SELECT a.id, a.exam_id, a.hall_id, a.invigilator_id,
               COALESCE(a.checkin_status, 'Pending') AS checkin_status,
               a.checked_in_at,
               COALESCE(a.checkin_note, '') AS checkin_note,
               e.subject_code, e.subject_name, e.exam_date, e.start_time, e.end_time,
               h.hall_name, h.location, h.capacity,
               u.name AS invigilator_name, u.username AS invigilator_username, u.department AS invigilator_dept,
               (SELECT COUNT(*) FROM seating s WHERE s.exam_id = a.exam_id AND s.hall_id = a.hall_id) AS student_count
        FROM assignments a
        JOIN exams e ON a.exam_id = e.id
        JOIN halls h ON a.hall_id = h.id
        JOIN users u ON a.invigilator_id = u.id
        WHERE 1=1
    `;
    const params = [];
    if (req.session.role === 'invigilator') {
        sql += ' AND a.invigilator_id = ?';
        params.push(req.session.userId);
    }
    if (req.query.exam_id) {
        sql += ' AND a.exam_id = ?';
        params.push(req.query.exam_id);
    }
    if (req.query.checkin_status) {
        const filterStatus = cleanStr(req.query.checkin_status);
        if (['Pending', 'Reported'].includes(filterStatus)) {
            sql += " AND COALESCE(a.checkin_status, 'Pending') = ?";
            params.push(filterStatus);
        }
    }
    sql += ' ORDER BY e.exam_date ASC, e.start_time ASC, h.hall_name ASC';

    db.all(sql, params, (err, rows) => {
        if (err) return handleDbError(res, err, 'Failed to fetch assignments');
        res.json(rows);
    });
};

exports.checkInAssignment = async (req, res) => {
    const assignmentId = Number(req.params.id);
    const requestedStatus = cleanStr(req.body.status || 'Reported');
    const note = cleanStr(req.body.note).slice(0, 200);

    if (!isPositiveInt(assignmentId)) {
        return res.status(400).json({ error: 'Valid assignment ID is required.' });
    }
    if (!['Reported', 'Pending'].includes(requestedStatus)) {
        return res.status(400).json({ error: 'Status must be Reported or Pending.' });
    }

    try {
        const assignment = await db.getAsync(
            `SELECT a.*, e.subject_name, e.exam_date, e.start_time, e.end_time,
                    h.hall_name, u.name AS invig_name, u.username AS invig_username
             FROM assignments a
             JOIN exams e ON a.exam_id = e.id
             JOIN halls h ON a.hall_id = h.id
             JOIN users u ON a.invigilator_id = u.id
             WHERE a.id = ?`,
            [assignmentId]
        );
        if (!assignment) {
            return res.status(404).json({ error: 'Duty assignment not found.' });
        }

        if (req.session.role === 'invigilator' && Number(assignment.invigilator_id) !== Number(req.session.userId)) {
            return res.status(403).json({ error: 'You can only check in for your own assigned duties.' });
        }

        if (requestedStatus === 'Reported') {
            await db.runAsync(
                "UPDATE assignments SET checkin_status = 'Reported', checked_in_at = CURRENT_TIMESTAMP, checkin_note = ? WHERE id = ?",
                [note, assignmentId]
            );
            await logAudit(
                req,
                'INVIGILATOR_CHECKIN',
                `Reported for duty at ${assignment.hall_name} — ${assignment.subject_name} (${assignment.exam_date})${note ? ` [${note}]` : ''}`
            );
        } else {
            await db.runAsync(
                "UPDATE assignments SET checkin_status = 'Pending', checked_in_at = NULL, checkin_note = '' WHERE id = ?",
                [assignmentId]
            );
            await logAudit(
                req,
                'INVIGILATOR_CHECKIN_RESET',
                `Reset hall check-in for ${assignment.invig_name || assignment.invig_username} at ${assignment.hall_name} (${assignment.subject_name})`
            );
        }

        const updated = await db.getAsync(
            `SELECT id, exam_id, hall_id, invigilator_id,
                    COALESCE(checkin_status, 'Pending') AS checkin_status,
                    checked_in_at,
                    COALESCE(checkin_note, '') AS checkin_note
             FROM assignments WHERE id = ?`,
            [assignmentId]
        );

        res.json({
            message: requestedStatus === 'Reported'
                ? `Checked in for ${assignment.hall_name} (${assignment.subject_name}).`
                : `Check-in status reset to Pending for ${assignment.hall_name}.`,
            assignment: updated
        });
    } catch (err) {
        handleDbError(res, err, 'Failed to update duty check-in status');
    }
};

/* ===========================
   SEATING, CONFLICTS & GRID LOGIC (Phase 1)
   =========================== */

async function getOverlapContext(exam) {
    const sameDateExams = await db.allAsync('SELECT * FROM exams WHERE exam_date = ? AND id != ?', [exam.exam_date, exam.id]);
    const overlappingExams = sameDateExams.filter((other) => isTimeOverlap(exam, other));
    const overlapIds = overlappingExams.map((e) => e.id);

    const bookedHalls = new Map(); // hall_id -> exam
    const busyInvigilators = new Map(); // invigilator_id -> exam
    const busyStudentIds = new Set();

    if (overlapIds.length > 0) {
        const placeholders = overlapIds.map(() => '?').join(',');
        const overlapById = new Map(overlappingExams.map((e) => [e.id, e]));

        const [seatedRows, assignedRows] = await Promise.all([
            db.allAsync(`SELECT DISTINCT exam_id, hall_id, student_id FROM seating WHERE exam_id IN (${placeholders})`, overlapIds),
            db.allAsync(`SELECT DISTINCT exam_id, hall_id, invigilator_id FROM assignments WHERE exam_id IN (${placeholders})`, overlapIds)
        ]);

        for (const r of seatedRows) {
            if (!bookedHalls.has(r.hall_id)) bookedHalls.set(r.hall_id, overlapById.get(r.exam_id));
            busyStudentIds.add(r.student_id);
        }
        for (const r of assignedRows) {
            if (!bookedHalls.has(r.hall_id)) bookedHalls.set(r.hall_id, overlapById.get(r.exam_id));
            if (!busyInvigilators.has(r.invigilator_id)) busyInvigilators.set(r.invigilator_id, overlapById.get(r.exam_id));
        }
    }

    return { overlappingExams, bookedHalls, busyInvigilators, busyStudentIds };
}

exports.getExamReadiness = async (req, res) => {
    try {
        const exam = await db.getAsync('SELECT * FROM exams WHERE id = ?', [req.params.id]);
        if (!exam) return res.status(404).json({ error: 'Exam not found.' });

        const [halls, allStudents, invigs, currentSeating, overlapCtx] = await Promise.all([
            db.allAsync('SELECT * FROM halls ORDER BY hall_name ASC'),
            db.allAsync('SELECT id, roll_no, name, department, section, year_semester FROM students ORDER BY roll_no ASC'),
            db.allAsync("SELECT id, username, name, department FROM users WHERE role = 'invigilator' ORDER BY id ASC"),
            db.allAsync('SELECT DISTINCT hall_id FROM seating WHERE exam_id = ?', [exam.id]),
            getOverlapContext(exam)
        ]);

        const eligibleStudents = filterEligibleStudents(allStudents, exam);
        const branchCounts = {};
        for (const st of eligibleStudents) {
            const dept = cleanUpper(st.department) || 'GENERAL';
            branchCounts[dept] = (branchCounts[dept] || 0) + 1;
        }

        const currentHallIds = new Set(currentSeating.map((r) => r.hall_id));
        const annotatedHalls = halls.map((h) => {
            const dims = computeHallDimensions(h);
            const conflictExam = overlapCtx.bookedHalls.get(h.id);
            return {
                id: h.id,
                hall_name: h.hall_name,
                capacity: h.capacity,
                location: h.location,
                rows: dims.rows,
                cols: dims.cols,
                booked: Boolean(conflictExam),
                booked_by: conflictExam ? `${conflictExam.subject_name} (${conflictExam.start_time}–${conflictExam.end_time})` : null,
                currently_used: currentHallIds.has(h.id)
            };
        });

        const conflictingStudents = eligibleStudents.filter((st) => overlapCtx.busyStudentIds.has(st.id));
        const freeInvigs = invigs.filter((u) => !overlapCtx.busyInvigilators.has(u.id));
        const availableCapacity = annotatedHalls
            .filter((h) => !h.booked)
            .reduce((sum, h) => sum + Number(h.capacity || 0), 0);

        res.json({
            exam,
            total_students: allStudents.length,
            eligible_count: eligibleStudents.length,
            branch_counts: branchCounts,
            overlapping_exams: overlapCtx.overlappingExams.map((e) => ({
                id: e.id,
                subject_name: e.subject_name,
                start_time: e.start_time,
                end_time: e.end_time
            })),
            conflicting_students_count: conflictingStudents.length,
            halls: annotatedHalls,
            available_capacity: availableCapacity,
            total_invigilators: invigs.length,
            free_invigilators_count: freeInvigs.length,
            busy_invigilators: invigs
                .filter((u) => overlapCtx.busyInvigilators.has(u.id))
                .map((u) => ({
                    id: u.id,
                    name: u.name || u.username,
                    exam: overlapCtx.busyInvigilators.get(u.id).subject_name
                }))
        });
    } catch (err) {
        handleDbError(res, err, 'Failed to check exam readiness');
    }
};

exports.generateSeating = async (req, res) => {
    const examId = req.body.exam_id;
    const requestedMode = cleanStr(req.body.mode || 'alternate_branch');
    const mode = VALID_MODES.includes(requestedMode) ? requestedMode : 'alternate_branch';
    const requestedHallIds = Array.isArray(req.body.hall_ids)
        ? req.body.hall_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0)
        : null;

    if (!examId) return res.status(400).json({ error: 'Please select an exam.' });

    try {
        const exam = await db.getAsync('SELECT * FROM exams WHERE id = ?', [examId]);
        if (!exam) return res.status(404).json({ error: 'Exam not found.' });

        const [allHalls, allStudents, allInvigs, overlapCtx] = await Promise.all([
            db.allAsync('SELECT * FROM halls ORDER BY hall_name ASC'),
            db.allAsync('SELECT * FROM students ORDER BY roll_no ASC'),
            db.allAsync("SELECT * FROM users WHERE role = 'invigilator' ORDER BY id ASC"),
            getOverlapContext(exam)
        ]);

        if (allHalls.length === 0) {
            return res.status(400).json({ error: 'No exam halls available. Please add at least one hall first.' });
        }

        // 1. Filter eligible students by exam target_departments / year / section
        const eligibleStudents = filterEligibleStudents(allStudents, exam);
        if (eligibleStudents.length === 0) {
            return res.status(400).json({
                error: 'No students match this exam\'s eligibility filters (department / year / section).'
            });
        }

        // 2. Check student double-booking across overlapping exams
        const doubleBookedStudents = eligibleStudents.filter((st) => overlapCtx.busyStudentIds.has(st.id));
        if (doubleBookedStudents.length > 0) {
            return res.status(409).json({
                error: `Conflict detected: ${doubleBookedStudents.length} eligible student(s) are already seated in an overlapping exam on ${exam.exam_date} (e.g., ${doubleBookedStudents[0].roll_no}).`
            });
        }

        // 3. Determine available halls & enforce hall double-booking prevention
        let selectedHalls;
        if (requestedHallIds && requestedHallIds.length > 0) {
            const hallIdSet = new Set(requestedHallIds);
            selectedHalls = allHalls.filter((h) => hallIdSet.has(h.id));
            if (selectedHalls.length === 0) {
                return res.status(400).json({ error: 'None of the selected halls exist.' });
            }
            const bookedSelected = selectedHalls.filter((h) => overlapCtx.bookedHalls.has(h.id));
            if (bookedSelected.length > 0) {
                const first = bookedSelected[0];
                const conflictExam = overlapCtx.bookedHalls.get(first.id);
                return res.status(409).json({
                    error: `Hall conflict: "${first.hall_name}" is already booked for "${conflictExam.subject_name}" (${conflictExam.start_time}–${conflictExam.end_time}).`
                });
            }
        } else {
            selectedHalls = allHalls.filter((h) => !overlapCtx.bookedHalls.has(h.id));
            if (selectedHalls.length === 0) {
                return res.status(409).json({
                    error: `All halls are already booked during ${exam.exam_date} (${exam.start_time}–${exam.end_time}).`
                });
            }
        }

        const totalCapacity = selectedHalls.reduce((sum, h) => sum + Number(h.capacity || 0), 0);
        if (totalCapacity < eligibleStudents.length) {
            return res.status(400).json({
                error: `Insufficient capacity: ${eligibleStudents.length} eligible student(s) need seats, but selected free halls only provide ${totalCapacity} seat(s).`
            });
        }

        // 4. Filter out invigilators busy in overlapping exams
        const freeInvigs = allInvigs.filter((u) => !overlapCtx.busyInvigilators.has(u.id));
        const warnings = [];

        // 5. Run Phase 1 seating algorithm
        const allocation = allocateHallSeats(eligibleStudents, selectedHalls, mode);
        const assignments = [];
        const teacherByHall = new Map();

        allocation.hallsUsed.forEach((entry, idx) => {
            const teacher = idx < freeInvigs.length ? freeInvigs[idx] : null;
            if (teacher) {
                teacherByHall.set(entry.hall.id, teacher);
                assignments.push({
                    exam_id: exam.id,
                    hall_id: entry.hall.id,
                    invigilator_id: teacher.id,
                    email: teacher.email,
                    name: teacher.name || teacher.username,
                    hall_name: entry.hall.hall_name,
                    subject_name: exam.subject_name,
                    exam_date: exam.exam_date,
                    start_time: exam.start_time,
                    end_time: exam.end_time
                });
            }
        });

        if (freeInvigs.length < allocation.hallsUsed.length) {
            warnings.push(
                `Only ${freeInvigs.length} conflict-free invigilator(s) available for ${allocation.hallsUsed.length} hall(s). ${allocation.hallsUsed.length - freeInvigs.length} hall(s) left unassigned (TBA).`
            );
        }
        if (mode === 'alternate_branch' && allocation.adjacentConflicts > 0) {
            warnings.push(
                `${allocation.adjacentConflicts} same-branch adjacent pair(s) could not be avoided due to branch distribution.`
            );
        }

        const seating = allocation.placements.map((p) => {
            const teacher = teacherByHall.get(p.hall_id);
            return {
                exam_id: exam.id,
                student_id: p.student.id,
                hall_id: p.hall_id,
                seat_number: p.seat_number,
                seat_row: p.seat_row,
                seat_col: p.seat_col,
                student_email: p.student.email,
                student_name: p.student.name,
                roll_no: p.student.roll_no,
                department: p.student.department,
                hall_name: p.hall_name,
                subject_name: exam.subject_name,
                exam_date: exam.exam_date,
                start_time: exam.start_time,
                end_time: exam.end_time,
                teacher_name: teacher ? (teacher.name || teacher.username) : 'TBA'
            };
        });

        await db.runAsync('BEGIN TRANSACTION');
        await db.runAsync('DELETE FROM duty_swaps WHERE assignment_id IN (SELECT id FROM assignments WHERE exam_id = ?)', [exam.id]);
        await db.runAsync('DELETE FROM seating WHERE exam_id = ?', [exam.id]);
        await db.runAsync('DELETE FROM assignments WHERE exam_id = ?', [exam.id]);
        await db.runAsync('UPDATE exams SET seating_mode = ? WHERE id = ?', [mode, exam.id]);

        for (const a of assignments) {
            await db.runAsync(
                'INSERT INTO assignments (exam_id, hall_id, invigilator_id) VALUES (?, ?, ?)',
                [a.exam_id, a.hall_id, a.invigilator_id]
            );
        }
        for (const s of seating) {
            await db.runAsync(
                'INSERT INTO seating (exam_id, student_id, hall_id, seat_number, seat_row, seat_col) VALUES (?, ?, ?, ?, ?, ?)',
                [s.exam_id, s.student_id, s.hall_id, s.seat_number, s.seat_row, s.seat_col]
            );
        }
        await db.runAsync('COMMIT');
        await logAudit(req, 'SEATING_GENERATED', `Generated ${mode} seating for "${exam.subject_name}" (#${exam.id}): ${seating.length} student(s) across ${allocation.hallsUsed.length} hall(s)`);

        // Non-blocking email alerts
        sendEmailNotifications(seating, 'Exam Hall Ticket Released').catch((e) => console.error('Email error:', e.message));
        sendInvigilatorNotifications(assignments).catch((e) => console.error('Invigilator email error:', e.message));

        res.json({
            message: `Seating generated (${mode.replace('_', ' ')})! ${seating.length} student(s) across ${allocation.hallsUsed.length} hall(s). Adjacent same-branch conflicts: ${allocation.adjacentConflicts}.`,
            mode,
            eligible_count: eligibleStudents.length,
            halls_used: allocation.hallsUsed.length,
            assignments_saved: assignments.length,
            adjacent_conflicts: allocation.adjacentConflicts,
            warnings,
            data: seating
        });
    } catch (err) {
        await db.runAsync('ROLLBACK').catch(() => {});
        handleDbError(res, err, 'Failed to generate seating');
    }
};

exports.clearSeating = async (req, res) => {
    const examId = req.params.examId;
    try {
        await db.runAsync('BEGIN TRANSACTION');
        await db.runAsync('DELETE FROM duty_swaps WHERE assignment_id IN (SELECT id FROM assignments WHERE exam_id = ?)', [examId]);
        const seatRes = await db.runAsync('DELETE FROM seating WHERE exam_id = ?', [examId]);
        await db.runAsync('DELETE FROM assignments WHERE exam_id = ?', [examId]);
        await db.runAsync('COMMIT');
        await logAudit(req, 'SEATING_CLEARED', `Cleared ${seatRes.changes} seating allocation(s) for exam #${examId}`);
        res.json({ message: `Cleared ${seatRes.changes} seating allocation(s) and hall assignments.` });
    } catch (err) {
        await db.runAsync('ROLLBACK').catch(() => {});
        handleDbError(res, err, 'Failed to clear seating');
    }
};

exports.getSeatingGrid = async (req, res) => {
    const { exam_id, hall_id } = req.query;
    if (!exam_id) return res.status(400).json({ error: 'exam_id query parameter is required.' });

    try {
        const exam = await db.getAsync('SELECT * FROM exams WHERE id = ?', [exam_id]);
        if (!exam) return res.status(404).json({ error: 'Exam not found.' });

        let sql = `
            SELECT s.id AS seating_id, s.exam_id, s.student_id, s.hall_id,
                   s.seat_number, s.seat_row, s.seat_col, s.attendance,
                   st.roll_no, st.name AS student_name, st.department, st.section,
                   h.hall_name, h.capacity, h.location, h.rows, h.cols,
                   u.name AS teacher_name, u.username AS teacher_username
            FROM seating s
            JOIN students st ON s.student_id = st.id
            JOIN halls h ON s.hall_id = h.id
            LEFT JOIN assignments a ON (a.exam_id = s.exam_id AND a.hall_id = s.hall_id)
            LEFT JOIN users u ON a.invigilator_id = u.id
            WHERE s.exam_id = ?
        `;
        const params = [exam_id];

        if (hall_id) {
            sql += ' AND s.hall_id = ?';
            params.push(hall_id);
        }
        if (req.session.role === 'invigilator') {
            const myAssigns = await db.allAsync(
                'SELECT hall_id FROM assignments WHERE exam_id = ? AND invigilator_id = ?',
                [exam_id, req.session.userId]
            );
            if (myAssigns.length > 0) {
                const placeholders = myAssigns.map(() => '?').join(',');
                sql += ` AND s.hall_id IN (${placeholders})`;
                params.push(...myAssigns.map((a) => a.hall_id));
            }
        }
        sql += ' ORDER BY h.hall_name ASC, s.seat_row ASC, s.seat_col ASC, st.roll_no ASC';

        const rows = await db.allAsync(sql, params);

        // Assign fallback coordinates if viewing legacy seating records without seat_row/seat_col
        const byHall = new Map();
        for (const r of rows) {
            if (!byHall.has(r.hall_id)) {
                const dims = computeHallDimensions({ capacity: r.capacity, rows: r.rows, cols: r.cols });
                byHall.set(r.hall_id, {
                    hall_id: r.hall_id,
                    hall_name: r.hall_name,
                    location: r.location,
                    capacity: r.capacity,
                    rows: dims.rows,
                    cols: dims.cols,
                    teacher_name: r.teacher_name || r.teacher_username || 'TBA',
                    branch_counts: {},
                    seats: []
                });
            }
            const hallObj = byHall.get(r.hall_id);
            const fallbackIdx = hallObj.seats.length;
            const seatRow = r.seat_row || (Math.floor(fallbackIdx / hallObj.cols) + 1);
            const seatCol = r.seat_col || ((fallbackIdx % hallObj.cols) + 1);
            hallObj.rows = Math.max(hallObj.rows, seatRow);
            hallObj.cols = Math.max(hallObj.cols, seatCol);

            const dept = cleanUpper(r.department) || 'GENERAL';
            hallObj.branch_counts[dept] = (hallObj.branch_counts[dept] || 0) + 1;

            hallObj.seats.push({
                seating_id: r.seating_id,
                hall_id: r.hall_id,
                student_id: r.student_id,
                seat_number: r.seat_number,
                seat_row: seatRow,
                seat_col: seatCol,
                roll_no: r.roll_no,
                student_name: r.student_name,
                department: dept,
                section: r.section || 'A',
                attendance: r.attendance
            });
        }

        const allFlat = [...byHall.values()].flatMap((h) => h.seats);
        const conflictStats = countAdjacentConflicts(allFlat);

        const hallsOutput = [...byHall.values()].map((h) => {
            let hallConflicts = 0;
            const enrichedSeats = h.seats.map((s) => {
                const hasConflict = conflictStats.conflictKeys.has(`${h.hall_id}:${s.seat_row},${s.seat_col}`);
                return { ...s, conflict: hasConflict };
            });
            hallConflicts = countAdjacentConflicts(h.seats).count;
            return {
                ...h,
                occupied_count: enrichedSeats.length,
                adjacent_conflicts: hallConflicts,
                seats: enrichedSeats
            };
        });

        res.json({
            exam,
            seating_mode: exam.seating_mode || 'alternate_branch',
            total_seated: allFlat.length,
            total_adjacent_conflicts: conflictStats.count,
            halls: hallsOutput
        });
    } catch (err) {
        handleDbError(res, err, 'Failed to build seating grid');
    }
};

async function sendEmailNotifications(entries, subjectLine = 'Exam Hall Ticket Released') {
    const transporter = createTransporter();
    if (!transporter) return;

    for (const e of entries) {
        if (!e.student_email) continue;
        try {
            await transporter.sendMail({
                from: process.env.EMAIL_USER,
                to: e.student_email,
                subject: subjectLine,
                html: `<div style="font-family: Arial, sans-serif; line-height: 1.7; color: #1f2937; max-width: 600px;">
                    <h2 style="color:#047857; margin-bottom:8px;">Exam Seating Details</h2>
                    <p>Dear <strong>${escapeHtml(e.student_name || 'Candidate')}</strong>,</p>
                    <p><strong>Exam Subject:</strong> ${escapeHtml(e.subject_name)}<br>
                    <strong>Exam Date:</strong> ${escapeHtml(e.exam_date)}<br>
                    <strong>Time:</strong> ${escapeHtml(e.start_time)} – ${escapeHtml(e.end_time)}<br>
                    <strong>Exam Hall:</strong> ${escapeHtml(e.hall_name)}<br>
                    <strong>Seat Number:</strong> ${escapeHtml(e.seat_number)}<br>
                    <strong>Invigilator:</strong> ${escapeHtml(e.teacher_name || 'TBA')}<br>
                    <strong>Roll Number:</strong> ${escapeHtml(e.roll_no)}</p>
                    <p>Please arrive 15 minutes before the exam starts and bring your ID card and hall ticket.</p>
                    <p><a href="${BASE_URL}/html/auth.html" style="background:#047857;color:#fff;padding:10px 20px;text-decoration:none;border-radius:6px;display:inline-block;">Open Student Portal</a></p>
                </div>`
            });
        } catch (err) {
            console.error(`Failed to send email to ${e.student_email}:`, err.message);
        }
    }
}

async function sendInvigilatorNotifications(teachers) {
    const transporter = createTransporter();
    if (!transporter) return;

    for (const t of teachers) {
        if (!t.email) continue;
        try {
            await transporter.sendMail({
                from: process.env.EMAIL_USER,
                to: t.email,
                subject: 'Exam Invigilation Duty Assigned',
                html: `<div style="font-family: Arial, sans-serif; line-height: 1.6; color: #1f2937; max-width: 600px; border-top: 4px solid #047857; padding-top: 16px;">
                    <p>Dear <strong>${escapeHtml(t.name)}</strong>,</p>
                    <p>You have been assigned invigilation duty for the upcoming examination.</p>
                    <div style="background:#f8fafc;padding:16px;border-radius:10px;margin:16px 0;">
                        <p style="margin:4px 0;"><strong>Exam:</strong> ${escapeHtml(t.subject_name)}</p>
                        <p style="margin:4px 0;"><strong>Date:</strong> ${escapeHtml(t.exam_date)}</p>
                        <p style="margin:4px 0;"><strong>Time:</strong> ${escapeHtml(t.start_time)} – ${escapeHtml(t.end_time)}</p>
                        <p style="margin:4px 0;"><strong>Assigned Hall:</strong> <span style="color:#047857;font-weight:bold;">${escapeHtml(t.hall_name)}</span></p>
                    </div>
                    <p>Please arrive 30 minutes prior to the start time to oversee seating and attendance.</p>
                    <p><a href="${BASE_URL}/html/auth.html" style="background:#047857;color:#fff;padding:10px 20px;text-decoration:none;border-radius:6px;display:inline-block;">Open Invigilator Portal</a></p>
                </div>`
            });
        } catch (err) {
            console.error(`Failed to send email to invigilator ${t.email}:`, err.message);
        }
    }
}

exports.getSeating = async (req, res) => {
    const { student_id, exam_id, hall_id, department, attendance, search } = req.query;

    const fromJoinSql = `
        FROM seating s
        JOIN students st ON s.student_id = st.id
        JOIN halls h ON s.hall_id = h.id
        JOIN exams e ON s.exam_id = e.id
        LEFT JOIN assignments a ON (a.exam_id = s.exam_id AND a.hall_id = s.hall_id)
        LEFT JOIN users u ON a.invigilator_id = u.id
    `;
    let whereSql = 'WHERE 1=1';
    const params = [];

    // Enforce RBAC: students can ONLY view their own seating rows
    if (req.session.role === 'student') {
        whereSql += ' AND s.student_id = ?';
        params.push(req.session.userId);
    } else if (student_id) {
        whereSql += ' AND s.student_id = ?';
        params.push(student_id);
    }

    if (exam_id) {
        whereSql += ' AND s.exam_id = ?';
        params.push(exam_id);
    }
    if (hall_id) {
        whereSql += ' AND s.hall_id = ?';
        params.push(hall_id);
    }
    if (department) {
        whereSql += ' AND UPPER(st.department) = ?';
        params.push(cleanStr(department).toUpperCase());
    }
    if (attendance) {
        whereSql += ' AND s.attendance = ?';
        params.push(cleanStr(attendance));
    }
    if (search) {
        const like = `%${cleanStr(search).toLowerCase()}%`;
        whereSql += ' AND (LOWER(st.roll_no) LIKE ? OR LOWER(st.name) LIKE ? OR LOWER(s.seat_number) LIKE ? OR LOWER(h.hall_name) LIKE ?)';
        params.push(like, like, like, like);
    }

    try {
        const pg = getPaginationParams(req.query);
        let extraSummary = null;
        if (pg.paginated) {
            const agg = await db.getAsync(
                `SELECT COUNT(*) AS total,
                        SUM(CASE WHEN s.attendance = 'Present' THEN 1 ELSE 0 END) AS present,
                        SUM(CASE WHEN s.attendance = 'Absent' THEN 1 ELSE 0 END) AS absent
                 ${fromJoinSql} ${whereSql}`,
                params
            );
            const present = Number(agg?.present || 0);
            const absent = Number(agg?.absent || 0);
            const totalAll = Number(agg?.total || 0);
            extraSummary = {
                summary: {
                    total: totalAll,
                    present,
                    absent,
                    pending: Math.max(0, totalAll - present - absent)
                }
            };
        }

        const result = await queryPaginatedList({
            selectSql: `SELECT s.id AS seating_id, s.exam_id, s.student_id, s.hall_id,
                               s.seat_number, s.seat_row, s.seat_col, s.attendance,
                               st.name AS student_name, st.roll_no, st.department, st.photo_path,
                               h.hall_name, h.location AS hall_location,
                               e.subject_code, e.subject_name, e.exam_date, e.start_time, e.end_time,
                               u.name AS teacher_name ${fromJoinSql}`,
            countSql: `SELECT COUNT(*) AS total ${fromJoinSql}`,
            whereSql,
            orderSql: 'ORDER BY e.exam_date ASC, h.hall_name ASC, st.roll_no ASC',
            params,
            query: req.query,
            extraSummary
        });
        res.json(result);
    } catch (err) {
        handleDbError(res, err, 'Failed to fetch seating');
    }
};

exports.updateAttendance = async (req, res) => {
    const seatingId = req.body.seating_id;
    const status = cleanStr(req.body.status);
    if (!seatingId || !['Present', 'Absent', 'Not Marked'].includes(status)) {
        return res.status(400).json({ error: 'Valid seating_id and status (Present, Absent, or Not Marked) are required.' });
    }

    try {
        const detail = await db.getAsync(
            `SELECT s.seat_number, st.roll_no, st.name AS student_name, e.subject_name
             FROM seating s
             JOIN students st ON s.student_id = st.id
             JOIN exams e ON s.exam_id = e.id
             WHERE s.id = ?`,
            [seatingId]
        );
        const result = await db.runAsync('UPDATE seating SET attendance = ? WHERE id = ?', [status, seatingId]);
        if (result.changes === 0) return res.status(404).json({ error: 'Seating record not found.' });
        const desc = detail
            ? `Marked ${detail.roll_no} (${detail.student_name}) as "${status}" for ${detail.subject_name} (Seat ${detail.seat_number})`
            : `Marked seating #${seatingId} as "${status}"`;
        await logAudit(req, 'ATTENDANCE_UPDATED', desc);
        res.json({ message: `Attendance marked as ${status}.` });
    } catch (err) {
        handleDbError(res, err, 'Failed to update attendance');
    }
};

/* ===========================
   RESULTS
   =========================== */

exports.getResults = async (req, res) => {
    const fromJoinSql = `
        FROM results r
        JOIN exams e ON r.exam_id = e.id
        JOIN students st ON r.student_id = st.id
    `;
    let whereSql = 'WHERE 1=1';
    const params = [];

    if (req.session.role === 'student') {
        whereSql += ' AND r.student_id = ?';
        params.push(req.session.userId);
    } else if (req.query.student_id) {
        whereSql += ' AND r.student_id = ?';
        params.push(req.query.student_id);
    }
    if (req.query.exam_id) {
        whereSql += ' AND r.exam_id = ?';
        params.push(req.query.exam_id);
    }
    if (req.query.search) {
        const like = `%${cleanStr(req.query.search).toLowerCase()}%`;
        whereSql += ' AND (LOWER(st.roll_no) LIKE ? OR LOWER(st.name) LIKE ? OR LOWER(e.subject_name) LIKE ? OR LOWER(r.grade) LIKE ?)';
        params.push(like, like, like, like);
    }

    try {
        const result = await queryPaginatedList({
            selectSql: `SELECT r.id, r.student_id, r.exam_id, r.marks, r.grade, r.remarks,
                               st.roll_no, st.name AS student_name, st.department,
                               e.subject_code, e.subject_name, e.exam_date ${fromJoinSql}`,
            countSql: `SELECT COUNT(*) AS total ${fromJoinSql}`,
            whereSql,
            orderSql: 'ORDER BY e.exam_date DESC, st.roll_no ASC',
            params,
            query: req.query
        });
        res.json(result);
    } catch (err) {
        handleDbError(res, err, 'Failed to fetch results');
    }
};

exports.addResult = (req, res) => {
    const studentId = req.body.student_id;
    const examId = req.body.exam_id;
    const marks = Number(req.body.marks);
    const providedGrade = cleanStr(req.body.grade).toUpperCase();
    const remarks = cleanStr(req.body.remarks);

    if (!studentId || !examId || Number.isNaN(marks) || marks < 0 || marks > 100) {
        return res.status(400).json({ error: 'Student, Exam, and Marks (0–100) are required.' });
    }

    const grade = providedGrade || calculateGrade(marks);

    db.run(
        `INSERT INTO results (student_id, exam_id, marks, grade, remarks)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(student_id, exam_id) DO UPDATE SET
            marks = excluded.marks,
            grade = excluded.grade,
            remarks = excluded.remarks`,
        [studentId, examId, marks, grade, remarks],
        async (err) => {
            if (err) return handleDbError(res, err, 'Failed to publish result');
            await logAudit(req, 'RESULT_PUBLISHED', `Published result for student #${studentId}, exam #${examId}: ${marks} (${grade})`);
            res.json({ message: `Result published successfully (Grade: ${grade}).`, grade });
        }
    );
};

exports.deleteResult = async (req, res) => {
    try {
        const result = await db.runAsync('DELETE FROM results WHERE id = ?', [req.params.id]);
        if (result.changes === 0) return res.status(404).json({ error: 'Result not found.' });
        await logAudit(req, 'RESULT_DELETED', `Deleted result #${req.params.id}`);
        res.json({ message: 'Result deleted successfully.' });
    } catch (err) {
        handleDbError(res, err, 'Failed to delete result');
    }
};

/* ===========================
   HELP DESK QUERIES
   =========================== */

exports.getQueries = async (req, res) => {
    const fromJoinSql = 'FROM queries q JOIN students st ON q.student_id = st.id';
    let whereSql = 'WHERE 1=1';
    const params = [];

    if (req.session.role === 'student') {
        whereSql += ' AND q.student_id = ?';
        params.push(req.session.userId);
    }
    if (req.query.status) {
        whereSql += ' AND q.status = ?';
        params.push(cleanStr(req.query.status));
    }
    if (req.query.search) {
        const like = `%${cleanStr(req.query.search).toLowerCase()}%`;
        whereSql += ' AND (LOWER(q.subject) LIKE ? OR LOWER(q.message) LIKE ? OR LOWER(st.name) LIKE ? OR LOWER(st.roll_no) LIKE ?)';
        params.push(like, like, like, like);
    }

    try {
        const result = await queryPaginatedList({
            selectSql: `SELECT q.*, st.name AS student_name, st.roll_no, st.department ${fromJoinSql}`,
            countSql: `SELECT COUNT(*) AS total ${fromJoinSql}`,
            whereSql,
            orderSql: 'ORDER BY q.created_at DESC, q.id DESC',
            params,
            query: req.query
        });
        res.json(result);
    } catch (err) {
        handleDbError(res, err, 'Failed to fetch queries');
    }
};

exports.addQuery = (req, res) => {
    const subject = cleanStr(req.body.subject);
    const message = cleanStr(req.body.message);
    if (!subject || !message) {
        return res.status(400).json({ error: 'Subject and message are required.' });
    }
    db.run(
        'INSERT INTO queries (student_id, subject, message) VALUES (?, ?, ?)',
        [req.session.userId, subject, message],
        async function (err) {
            if (err) return handleDbError(res, err, 'Failed to submit query');
            await logAudit(req, 'QUERY_CREATED', `Submitted help desk query #${this.lastID}: "${subject}"`);
            res.status(201).json({ id: this.lastID, message: 'Query submitted successfully.' });
        }
    );
};

exports.resolveQuery = async (req, res) => {
    const response = cleanStr(req.body.response);
    if (!response) return res.status(400).json({ error: 'Response text is required.' });

    try {
        const result = await db.runAsync(
            "UPDATE queries SET response = ?, status = 'Resolved' WHERE id = ?",
            [response, req.params.id]
        );
        if (result.changes === 0) return res.status(404).json({ error: 'Query not found.' });
        await logAudit(req, 'QUERY_RESOLVED', `Resolved help desk query #${req.params.id}`);
        res.json({ message: 'Query resolved successfully.' });
    } catch (err) {
        handleDbError(res, err, 'Failed to resolve query');
    }
};

exports.deleteQuery = async (req, res) => {
    try {
        const result = await db.runAsync('DELETE FROM queries WHERE id = ?', [req.params.id]);
        if (result.changes === 0) return res.status(404).json({ error: 'Query not found.' });
        await logAudit(req, 'QUERY_DELETED', `Deleted help desk query #${req.params.id}`);
        res.json({ message: 'Query deleted successfully.' });
    } catch (err) {
        handleDbError(res, err, 'Failed to delete query');
    }
};

/* ===========================
   EXPORTS (PDF & CSV)
   =========================== */

exports.exportSeatingCSV = (req, res) => {
    const { exam_id, department, hall_id } = req.query;
    let sql = `
        SELECT st.roll_no, st.name AS student_name, st.department,
               e.subject_code, e.subject_name, e.exam_date, e.start_time, e.end_time,
               h.hall_name, s.seat_number, s.attendance
        FROM seating s
        JOIN students st ON s.student_id = st.id
        JOIN halls h ON s.hall_id = h.id
        JOIN exams e ON s.exam_id = e.id
        WHERE 1=1
    `;
    const params = [];
    if (exam_id) { sql += ' AND s.exam_id = ?'; params.push(exam_id); }
    if (hall_id) { sql += ' AND s.hall_id = ?'; params.push(hall_id); }
    if (department) { sql += ' AND st.department = ?'; params.push(cleanStr(department).toUpperCase()); }
    sql += ' ORDER BY e.exam_date ASC, h.hall_name ASC, st.roll_no ASC';

    db.all(sql, params, async (err, rows) => {
        if (err) return handleDbError(res, err, 'Failed to export CSV');
        const headers = ['Roll No', 'Student Name', 'Department', 'Subject Code', 'Subject', 'Date', 'Start', 'End', 'Hall', 'Seat No', 'Attendance'];
        const lines = [headers.join(',')];
        rows.forEach((r) => {
            lines.push([
                r.roll_no, r.student_name, r.department, r.subject_code, r.subject_name,
                r.exam_date, r.start_time, r.end_time, r.hall_name, r.seat_number, r.attendance
            ].map(escapeCsvCell).join(','));
        });
        await logAudit(req, 'ATTENDANCE_EXPORTED', `Exported ${rows.length} attendance record(s) as CSV${exam_id ? ` (exam #${exam_id})` : ''}`);
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="SeatingAttendanceReport.csv"');
        res.send(lines.join('\r\n'));
    });
};

exports.exportSeatingPDF = (req, res) => {
    const { exam_id, department, hall_id } = req.query;
    let sql = `
        SELECT s.*, st.name AS student_name, st.roll_no, st.department,
               h.hall_name, e.subject_name, e.exam_date
        FROM seating s
        JOIN students st ON s.student_id = st.id
        JOIN halls h ON s.hall_id = h.id
        JOIN exams e ON s.exam_id = e.id
        WHERE 1=1
    `;
    const params = [];
    if (exam_id) { sql += ' AND s.exam_id = ?'; params.push(exam_id); }
    if (hall_id) { sql += ' AND s.hall_id = ?'; params.push(hall_id); }
    if (department) { sql += ' AND st.department = ?'; params.push(cleanStr(department).toUpperCase()); }
    sql += ' ORDER BY e.exam_date ASC, h.hall_name ASC, st.roll_no ASC';

    db.all(sql, params, async (err, rows) => {
        if (err) return handleDbError(res, err, 'Failed to generate PDF');
        if (!rows || rows.length === 0) return res.status(404).send('No seating records found for the selected filters.');

        await logAudit(req, 'ATTENDANCE_EXPORTED', `Exported ${rows.length} attendance record(s) as PDF${exam_id ? ` (exam #${exam_id})` : ''}`);
        const doc = new PDFDocument({ margin: 40, size: 'A4', layout: 'landscape' });
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'attachment; filename="MasterChart.pdf"');
        doc.pipe(res);

        doc.font('Helvetica-Bold').fontSize(22).text('Exam Hall Management System', { align: 'center' });
        doc.fontSize(15).text('Seating & Attendance Master Report', { align: 'center' });
        doc.moveDown(0.5);
        const first = rows[0];
        const subtitle = exam_id
            ? `Subject: ${(first.subject_name || '').toUpperCase()} | Date: ${first.exam_date} | Dept: ${department || 'All'}`
            : `All Exams | Total Records: ${rows.length} | Dept: ${department || 'All'}`;
        doc.font('Helvetica').fontSize(11).text(subtitle, { align: 'center' });
        doc.moveDown(0.5);
        doc.moveTo(40, doc.y).lineTo(800, doc.y).stroke();
        doc.moveDown(0.5);

        const drawHeader = (yPos) => {
            doc.font('Helvetica-Bold').fontSize(10);
            doc.text('Roll No', 40, yPos);
            doc.text('Student Name', 135, yPos);
            doc.text('Branch', 315, yPos);
            doc.text('Hall', 395, yPos);
            doc.text('Seat No', 495, yPos);
            doc.text('Subject', 585, yPos);
            doc.text('Status', 725, yPos);
            doc.moveDown(0.4);
            doc.moveTo(40, doc.y).lineTo(800, doc.y).stroke();
            doc.moveDown(0.5);
        };

        drawHeader(doc.y);
        doc.font('Helvetica').fontSize(9);

        rows.forEach((r) => {
            if (doc.y > 520) {
                doc.addPage();
                drawHeader(40);
                doc.font('Helvetica').fontSize(9);
            }
            const curY = doc.y;
            doc.text(r.roll_no || '', 40, curY, { width: 90 });
            doc.text((r.student_name || '').toUpperCase(), 135, curY, { width: 175 });
            doc.text((r.department || '').toUpperCase(), 315, curY, { width: 75 });
            doc.text(r.hall_name || '', 395, curY, { width: 95 });
            doc.text(r.seat_number || '', 495, curY, { width: 85 });
            doc.text((r.subject_name || '').toUpperCase(), 585, curY, { width: 135 });
            doc.text(r.attendance || 'Not Marked', 725, curY, { width: 75 });
            doc.moveDown(1.2);
        });

        doc.end();
    });
};

exports.exportHallTicketPDF = async (req, res) => {
    const targetStudentId = (req.session.role === 'admin' && req.query.student_id)
        ? req.query.student_id
        : (req.session.role === 'student' ? req.session.userId : null);

    if (!targetStudentId) {
        return res.status(400).send('Student ID is required.');
    }

    const query = `
        SELECT st.*, e.subject_name, e.subject_code, e.exam_date, e.start_time, e.end_time,
               h.hall_name, s.seat_number
        FROM seating s
        JOIN students st ON s.student_id = st.id
        JOIN exams e ON s.exam_id = e.id
        JOIN halls h ON s.hall_id = h.id
        WHERE st.id = ?
        ORDER BY e.exam_date ASC, e.start_time ASC
    `;

    try {
        const rows = await db.allAsync(query, [targetStudentId]);
        if (!rows || rows.length === 0) {
            return res.status(404).send('No hall ticket found yet. Seating may not be generated.');
        }

        const s = rows[0];
        const qrToken = createQrToken(s.id, s.roll_no);
        const qrBuffer = await generateQrBuffer(qrToken);
        await logAudit(req, 'HALL_TICKET_DOWNLOADED', `Downloaded Hall Ticket PDF for ${s.roll_no} (${s.name})`);

        const doc = new PDFDocument({ margin: 40, size: 'A4' });
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="HallTicket_${s.roll_no}.pdf"`);
        doc.pipe(res);

        doc.fillColor('#047857').font('Helvetica-Bold').fontSize(22).text('EXAM HALL MANAGEMENT SYSTEM', { align: 'center' });
        doc.fillColor('#111827').fontSize(13).text('OFFICIAL ADMIT CARD / HALL TICKET', { align: 'center' });
        doc.moveDown(0.5);
        doc.moveTo(40, doc.y).lineTo(555, doc.y).stroke();
        doc.moveDown(0.8);

        const infoY = doc.y;
        doc.fontSize(11);
        doc.font('Helvetica-Bold').text('Hall Ticket / Roll No:', 40, infoY);
        doc.font('Helvetica').text(s.roll_no || '', 170, infoY);
        doc.font('Helvetica-Bold').text('Student Name:', 40, infoY + 20);
        doc.font('Helvetica').text((s.name || '').toUpperCase(), 170, infoY + 20);
        doc.font('Helvetica-Bold').text('Father Name:', 40, infoY + 40);
        doc.font('Helvetica').text((s.father_name || '-').toUpperCase(), 170, infoY + 40);
        doc.font('Helvetica-Bold').text('Branch / Section:', 40, infoY + 60);
        doc.font('Helvetica').text(`${(s.department || '').toUpperCase()} / ${(s.section || 'A').toUpperCase()}`, 170, infoY + 60);
        doc.font('Helvetica-Bold').text('Year / Semester:', 40, infoY + 80);
        doc.font('Helvetica').text(s.year_semester || '-', 170, infoY + 80);

        if (s.photo_path) {
            try {
                const p = path.join(__dirname, '../public', s.photo_path);
                if (fs.existsSync(p)) doc.image(p, 445, infoY - 5, { width: 95, height: 110 });
            } catch (_) {}
        }

        doc.y = infoY + 125;
        const tableTop = doc.y;
        doc.rect(40, tableTop, 515, 24).fill('#f1f5f9').stroke();
        doc.fillColor('#111827').font('Helvetica-Bold').fontSize(9);
        doc.text('Date', 48, tableTop + 8);
        doc.text('Time', 115, tableTop + 8);
        doc.text('Code', 200, tableTop + 8);
        doc.text('Subject', 260, tableTop + 8);
        doc.text('Hall / Seat', 445, tableTop + 8);

        let currentY = tableTop + 24;
        doc.font('Helvetica').fontSize(9);
        rows.forEach((r) => {
            doc.rect(40, currentY, 515, 24).stroke();
            doc.text(r.exam_date || '', 48, currentY + 8, { width: 65 });
            doc.text(`${r.start_time}-${r.end_time}`, 115, currentY + 8, { width: 82 });
            doc.text((r.subject_code || '-').toUpperCase(), 200, currentY + 8, { width: 55 });
            doc.text((r.subject_name || '').toUpperCase(), 260, currentY + 8, { width: 180 });
            doc.text(`${r.hall_name} / ${r.seat_number}`, 445, currentY + 8, { width: 105 });
            currentY += 24;
        });

        doc.y = currentY + 45;
        const sigY = doc.y;
        if (s.signature_path) {
            try {
                const p = path.join(__dirname, '../public', s.signature_path);
                if (fs.existsSync(p)) doc.image(p, 40, sigY - 30, { width: 100, height: 35 });
            } catch (_) {}
        }
        doc.font('Helvetica-Bold').fontSize(10).text('Signature of Student', 40, sigY + 12);

        // Embedded Signed QR Code (center)
        doc.image(qrBuffer, 250, sigY - 30, { width: 82, height: 82 });
        doc.font('Helvetica').fontSize(7).text('Scan to Verify Attendance', 236, sigY + 55, { align: 'center', width: 110 });

        doc.font('Helvetica-Bold').fontSize(10);
        doc.text('(Digitally Issued)', 390, sigY - 12, { align: 'center', width: 160 });
        doc.text('Controller of Examinations', 390, sigY + 12, { align: 'center', width: 160 });

        doc.y = sigY + 80;
        doc.font('Helvetica-Bold').fontSize(11).text('INSTRUCTIONS', 40, doc.y, { align: 'center', width: 515, underline: true });
        doc.moveDown(0.5);
        doc.font('Helvetica').fontSize(9);
        [
            '1. Arrive at the examination hall at least 15 minutes before the start time.',
            '2. Bring this hall ticket and a valid college ID card for every exam.',
            '3. Books, notebooks, smartwatches, mobile phones, and electronic gadgets are prohibited.',
            '4. Follow all instructions given by the assigned invigilator.'
        ].forEach((line) => {
            doc.text(line, 40, doc.y, { width: 515 });
            doc.moveDown(0.35);
        });

        doc.end();
    } catch (err) {
        handleDbError(res, err, 'Failed to generate hall ticket');
    }
};


/* ===========================
   PHASE 2: TEMPLATES & BULK IMPORTS (EXAMS & RESULTS)
   =========================== */

exports.downloadTemplate = (req, res) => {
    const type = cleanStr(req.params.type).toLowerCase();
    const tpl = buildSampleTemplateBuffer(type);
    if (!tpl) {
        return res.status(404).json({ error: 'Unknown template type. Use students, exams, or results.' });
    }
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${tpl.filename}"`);
    res.send(tpl.buffer);
};

exports.bulkImportExams = async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'Please upload an Excel or CSV file.' });
    const tempPath = req.file.path;

    try {
        const workbook = xlsx.readFile(tempPath);
        const sheetName = workbook.SheetNames[0];
        if (!sheetName) return res.status(400).json({ error: 'The uploaded spreadsheet has no sheets.' });

        const rawRows = xlsx.utils.sheet_to_json(workbook.Sheets[sheetName]);
        if (rawRows.length === 0) return res.status(400).json({ error: 'The uploaded spreadsheet is empty.' });

        const existingExams = await db.allAsync('SELECT * FROM exams');
        const simulatedExams = existingExams.slice();
        const validToInsert = [];
        const errors = [];

        rawRows.forEach((raw, idx) => {
            const rowNum = idx + 2;
            const n = {};
            Object.keys(raw).forEach((k) => {
                n[k.toLowerCase().replace(/[\s()._/-]/g, '')] = raw[k];
            });

            const subjectCode = cleanStr(n.subjectcode || n.code).toUpperCase();
            const subjectName = cleanStr(n.subjectname || n.subject || n.examname).toUpperCase();
            const examDate = normalizeSpreadsheetDate(n.examdateyyyyymmdd || n.examdate || n.date);
            const startTime = normalizeSpreadsheetTime(n.starttimehhmm || n.starttime || n.start);
            const endTime = normalizeSpreadsheetTime(n.endtimehhmm || n.endtime || n.end);
            const targetDepartments = formatTargetList(n.targetdepartments || n.eligibledepts || n.departments || n.dept);
            const targetYear = formatTargetList(n.targetyear || n.yearsemester || n.year);
            const targetSection = formatTargetList(n.targetsection || n.section);

            if (!subjectName || !isValidDate(examDate) || !isValidTime(startTime) || !isValidTime(endTime)) {
                errors.push(`Row ${rowNum}: Missing/invalid subject name, date (YYYY-MM-DD), start time, or end time.`);
                return;
            }
            if (startTime >= endTime) {
                errors.push(`Row ${rowNum} (${subjectName}): End time must be after start time.`);
                return;
            }

            const candidate = {
                subject_code: subjectCode,
                subject_name: subjectName,
                exam_date: examDate,
                start_time: startTime,
                end_time: endTime,
                target_departments: targetDepartments,
                target_year: targetYear,
                target_section: targetSection
            };

            const conflict = simulatedExams.find(
                (other) => isTimeOverlap(candidate, other) && isEligibilityOverlap(candidate, other)
            );
            if (conflict) {
                errors.push(`Row ${rowNum} (${subjectName}): Schedule conflict with "${conflict.subject_name}" (${conflict.exam_date} ${conflict.start_time}–${conflict.end_time}).`);
                return;
            }

            simulatedExams.push(candidate);
            validToInsert.push(candidate);
        });

        if (validToInsert.length === 0) {
            return res.status(400).json({
                error: errors[0] || 'No valid exams found to import.',
                errors
            });
        }

        await db.runAsync('BEGIN TRANSACTION');
        for (const item of validToInsert) {
            await db.runAsync(
                `INSERT INTO exams (subject_code, subject_name, exam_date, start_time, end_time, target_departments, target_year, target_section)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    item.subject_code,
                    item.subject_name,
                    item.exam_date,
                    item.start_time,
                    item.end_time,
                    item.target_departments,
                    item.target_year,
                    item.target_section
                ]
            );
        }
        await db.runAsync('COMMIT');
        await logAudit(req, 'EXAMS_BULK_IMPORTED', `Bulk imported ${validToInsert.length} exam(s) (${errors.length} skipped)`);

        res.json({
            message: `Imported ${validToInsert.length} exam(s)${errors.length ? ` (${errors.length} row(s) skipped)` : ''}.`,
            imported_count: validToInsert.length,
            skipped_count: errors.length,
            errors
        });
    } catch (err) {
        await db.runAsync('ROLLBACK').catch(() => {});
        handleDbError(res, err, 'Failed to bulk import exams');
    } finally {
        if (fs.existsSync(tempPath)) {
            try { fs.unlinkSync(tempPath); } catch (_) {}
        }
    }
};

exports.bulkImportResults = async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'Please upload an Excel or CSV file.' });
    const tempPath = req.file.path;
    const fallbackExamId = req.body.exam_id ? Number(req.body.exam_id) : null;

    try {
        const workbook = xlsx.readFile(tempPath);
        const sheetName = workbook.SheetNames[0];
        if (!sheetName) return res.status(400).json({ error: 'The uploaded spreadsheet has no sheets.' });

        const rawRows = xlsx.utils.sheet_to_json(workbook.Sheets[sheetName]);
        if (rawRows.length === 0) return res.status(400).json({ error: 'The uploaded spreadsheet is empty.' });

        const [students, exams] = await Promise.all([
            db.allAsync('SELECT id, roll_no FROM students'),
            db.allAsync('SELECT id, subject_code, subject_name, exam_date FROM exams')
        ]);

        const studentByRoll = new Map(students.map((s) => [cleanUpper(s.roll_no), s]));
        const examById = new Map(exams.map((e) => [e.id, e]));

        const validRows = [];
        const errors = [];

        rawRows.forEach((raw, idx) => {
            const rowNum = idx + 2;
            const n = {};
            Object.keys(raw).forEach((k) => {
                n[k.toLowerCase().replace(/[\s()._/-]/g, '')] = raw[k];
            });

            const rollNo = cleanStr(n.rollno || n.rollnumber || n.studentroll).toUpperCase();
            const subjectCode = cleanStr(n.subjectcode || n.code).toUpperCase();
            const examDate = normalizeSpreadsheetDate(n.examdate || n.date);
            const marksVal = n.marks0100 ?? n.marks ?? n.score;
            const marks = Number(marksVal);
            const rawGrade = cleanStr(n.gradeoptionalautoifblank || n.grade).toUpperCase();
            const remarks = cleanStr(n.remarks || n.remark);

            const student = studentByRoll.get(rollNo);
            if (!student) {
                errors.push(`Row ${rowNum}: Student roll number "${rollNo || '(empty)'}" not found.`);
                return;
            }

            let exam = null;
            if (subjectCode) {
                const codeMatches = exams.filter((e) => cleanUpper(e.subject_code) === subjectCode);
                if (examDate) {
                    exam = codeMatches.find((e) => e.exam_date === examDate) || null;
                } else if (codeMatches.length === 1) {
                    exam = codeMatches[0];
                } else if (codeMatches.length > 1) {
                    errors.push(`Row ${rowNum}: Multiple exams share code "${subjectCode}"; add Exam Date column to disambiguate.`);
                    return;
                }
            } else if (fallbackExamId && examById.has(fallbackExamId)) {
                exam = examById.get(fallbackExamId);
            }

            if (!exam) {
                errors.push(`Row ${rowNum}: Exam "${subjectCode || '(no code)'}" not found. Include a valid Subject Code or select a default exam.`);
                return;
            }
            if (marksVal === undefined || marksVal === '' || Number.isNaN(marks) || marks < 0 || marks > 100) {
                errors.push(`Row ${rowNum} (${rollNo}): Marks must be a number between 0 and 100.`);
                return;
            }

            const grade = rawGrade || calculateGrade(marks);
            validRows.push({
                student_id: student.id,
                exam_id: exam.id,
                marks: Math.round(marks),
                grade,
                remarks
            });
        });

        if (validRows.length === 0) {
            return res.status(400).json({
                error: errors[0] || 'No valid results found to import.',
                errors
            });
        }

        await db.runAsync('BEGIN TRANSACTION');
        for (const r of validRows) {
            await db.runAsync(
                `INSERT INTO results (student_id, exam_id, marks, grade, remarks)
                 VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT(student_id, exam_id) DO UPDATE SET
                    marks = excluded.marks,
                    grade = excluded.grade,
                    remarks = excluded.remarks`,
                [r.student_id, r.exam_id, r.marks, r.grade, r.remarks]
            );
        }
        await db.runAsync('COMMIT');
        await logAudit(req, 'RESULTS_BULK_IMPORTED', `Bulk imported ${validRows.length} result(s) (${errors.length} skipped)`);

        res.json({
            message: `Imported ${validRows.length} result(s) with auto-grading${errors.length ? ` (${errors.length} row(s) skipped)` : ''}.`,
            imported_count: validRows.length,
            skipped_count: errors.length,
            errors
        });
    } catch (err) {
        await db.runAsync('ROLLBACK').catch(() => {});
        handleDbError(res, err, 'Failed to bulk import results');
    } finally {
        if (fs.existsSync(tempPath)) {
            try { fs.unlinkSync(tempPath); } catch (_) {}
        }
    }
};

/* ===========================
   PHASE 2: NOTICE BOARD / ANNOUNCEMENTS
   =========================== */

async function broadcastNoticeEmails(notice) {
    const transporter = createTransporter();
    if (!transporter) return;

    const recipients = new Set();
    if (notice.audience === 'ALL' || notice.audience === 'student') {
        const studentEmails = await db.allAsync("SELECT email FROM students WHERE email IS NOT NULL AND email != ''");
        studentEmails.forEach((r) => recipients.add(r.email));
    }
    if (notice.audience === 'ALL' || notice.audience === 'invigilator') {
        const invigEmails = await db.allAsync("SELECT email FROM users WHERE role = 'invigilator' AND email IS NOT NULL AND email != ''");
        invigEmails.forEach((r) => recipients.add(r.email));
    }

    for (const email of recipients) {
        try {
            await transporter.sendMail({
                from: process.env.EMAIL_USER,
                to: email,
                subject: `[${notice.priority}] Exam Notice: ${notice.title}`,
                html: `<div style="font-family: Arial, sans-serif; line-height: 1.6; color: #1f2937; max-width: 600px;">
                    <p style="font-size:12px;font-weight:bold;color:#047857;text-transform:uppercase;">${escapeHtml(notice.priority)} Announcement</p>
                    <h2 style="margin-top:4px;color:#0f172a;">${escapeHtml(notice.title)}</h2>
                    <p style="white-space:pre-line;">${escapeHtml(notice.message)}</p>
                    <p><a href="${BASE_URL}/html/auth.html" style="background:#047857;color:#fff;padding:10px 18px;text-decoration:none;border-radius:6px;display:inline-block;">Open EHMS Portal</a></p>
                </div>`
            });
        } catch (err) {
            console.error(`Failed to send notice email to ${email}:`, err.message);
        }
    }
}

exports.getNotices = async (req, res) => {
    const fromJoinSql = 'FROM notices n LEFT JOIN users u ON n.created_by = u.id';
    let whereSql = 'WHERE 1=1';
    const params = [];

    if (req.session.role === 'student') {
        whereSql += " AND n.audience IN ('ALL', 'student')";
    } else if (req.session.role === 'invigilator') {
        whereSql += " AND n.audience IN ('ALL', 'invigilator')";
    } else if (req.query.audience) {
        whereSql += ' AND n.audience = ?';
        params.push(cleanStr(req.query.audience));
    }

    if (req.query.priority) {
        whereSql += ' AND n.priority = ?';
        params.push(cleanStr(req.query.priority));
    }
    if (req.query.search) {
        const like = `%${cleanStr(req.query.search).toLowerCase()}%`;
        whereSql += ' AND (LOWER(n.title) LIKE ? OR LOWER(n.message) LIKE ?)';
        params.push(like, like);
    }

    const orderSql = `ORDER BY CASE n.priority WHEN 'Urgent' THEN 1 WHEN 'Important' THEN 2 ELSE 3 END, n.created_at DESC, n.id DESC`;

    try {
        const result = await queryPaginatedList({
            selectSql: `SELECT n.*, u.name AS author_name ${fromJoinSql}`,
            countSql: `SELECT COUNT(*) AS total ${fromJoinSql}`,
            whereSql,
            orderSql,
            params,
            query: req.query
        });
        res.json(result);
    } catch (err) {
        handleDbError(res, err, 'Failed to fetch notices');
    }
};

exports.addNotice = (req, res) => {
    const title = cleanStr(req.body.title);
    const message = cleanStr(req.body.message);
    const audience = cleanStr(req.body.audience || 'ALL');
    const priority = cleanStr(req.body.priority || 'Normal');
    const sendEmail = Boolean(req.body.send_email);

    if (!title || !message) {
        return res.status(400).json({ error: 'Notice title and message are required.' });
    }
    if (!['ALL', 'student', 'invigilator'].includes(audience)) {
        return res.status(400).json({ error: 'Invalid audience. Use ALL, student, or invigilator.' });
    }
    if (!['Normal', 'Important', 'Urgent'].includes(priority)) {
        return res.status(400).json({ error: 'Invalid priority. Use Normal, Important, or Urgent.' });
    }

    db.run(
        'INSERT INTO notices (title, message, audience, priority, created_by) VALUES (?, ?, ?, ?, ?)',
        [title, message, audience, priority, req.session.userId],
        async function (err) {
            if (err) return handleDbError(res, err, 'Failed to post notice');
            if (sendEmail) {
                broadcastNoticeEmails({ title, message, audience, priority })
                    .catch((e) => console.error('Notice broadcast error:', e.message));
            }
            await logAudit(req, 'NOTICE_CREATED', `Posted [${priority}] notice "${title}" (audience: ${audience})`);
            res.status(201).json({ id: this.lastID, message: 'Notice published successfully.' });
        }
    );
};

exports.updateNotice = async (req, res) => {
    const title = cleanStr(req.body.title);
    const message = cleanStr(req.body.message);
    const audience = cleanStr(req.body.audience || 'ALL');
    const priority = cleanStr(req.body.priority || 'Normal');

    if (!title || !message) {
        return res.status(400).json({ error: 'Notice title and message are required.' });
    }
    if (!['ALL', 'student', 'invigilator'].includes(audience) || !['Normal', 'Important', 'Urgent'].includes(priority)) {
        return res.status(400).json({ error: 'Invalid audience or priority.' });
    }

    try {
        const result = await db.runAsync(
            'UPDATE notices SET title = ?, message = ?, audience = ?, priority = ? WHERE id = ?',
            [title, message, audience, priority, req.params.id]
        );
        if (result.changes === 0) return res.status(404).json({ error: 'Notice not found.' });
        await logAudit(req, 'NOTICE_UPDATED', `Updated notice #${req.params.id}: "${title}"`);
        res.json({ message: 'Notice updated successfully.' });
    } catch (err) {
        handleDbError(res, err, 'Failed to update notice');
    }
};

exports.deleteNotice = async (req, res) => {
    try {
        const result = await db.runAsync('DELETE FROM notices WHERE id = ?', [req.params.id]);
        if (result.changes === 0) return res.status(404).json({ error: 'Notice not found.' });
        await logAudit(req, 'NOTICE_DELETED', `Deleted notice #${req.params.id}`);
        res.json({ message: 'Notice deleted successfully.' });
    } catch (err) {
        handleDbError(res, err, 'Failed to delete notice');
    }
};

/* ===========================
   PHASE 2: INVIGILATOR DUTY ORDER PDF & SWAP WORKFLOW
   =========================== */

exports.getInvigilatorPeers = (req, res) => {
    db.all(
        "SELECT id, username, name, department FROM users WHERE role = 'invigilator' ORDER BY name ASC, username ASC",
        [],
        (err, rows) => {
            if (err) return handleDbError(res, err, 'Failed to fetch invigilators');
            res.json(rows || []);
        }
    );
};

exports.exportDutyOrderPDF = (req, res) => {
    const targetInvigId = req.session.role === 'invigilator'
        ? req.session.userId
        : (req.query.invigilator_id || null);

    let sql = `
        SELECT a.id AS assignment_id,
               e.subject_code, e.subject_name, e.exam_date, e.start_time, e.end_time,
               h.hall_name, h.location, h.capacity,
               u.id AS invigilator_id, u.username, u.name AS invigilator_name, u.department, u.email, u.contact,
               (SELECT COUNT(*) FROM seating s WHERE s.exam_id = a.exam_id AND s.hall_id = a.hall_id) AS student_count
        FROM assignments a
        JOIN exams e ON a.exam_id = e.id
        JOIN halls h ON a.hall_id = h.id
        JOIN users u ON a.invigilator_id = u.id
        WHERE 1=1
    `;
    const params = [];
    if (targetInvigId) {
        sql += ' AND a.invigilator_id = ?';
        params.push(targetInvigId);
    }
    if (req.query.exam_id) {
        sql += ' AND a.exam_id = ?';
        params.push(req.query.exam_id);
    }
    sql += ' ORDER BY e.exam_date ASC, e.start_time ASC, h.hall_name ASC';

    db.all(sql, params, async (err, rows) => {
        if (err) return handleDbError(res, err, 'Failed to generate duty order PDF');
        if (!rows || rows.length === 0) {
            return res.status(404).send('No invigilation duty assignments found.');
        }

        const fileLabel = targetInvigId ? rows[0].username : 'All_Invigilators';
        await logAudit(req, 'DUTY_ORDER_DOWNLOADED', `Downloaded Duty Order PDF (${fileLabel})`);
        const doc = new PDFDocument({ margin: 40, size: 'A4' });
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="DutyOrder_${fileLabel}.pdf"`);
        doc.pipe(res);

        doc.fillColor('#047857').font('Helvetica-Bold').fontSize(20).text('EXAM HALL MANAGEMENT SYSTEM', { align: 'center' });
        doc.fillColor('#111827').fontSize(13).text('OFFICIAL INVIGILATION DUTY ORDER', { align: 'center' });
        doc.moveDown(0.5);
        doc.moveTo(40, doc.y).lineTo(555, doc.y).stroke();
        doc.moveDown(0.8);

        if (targetInvigId) {
            const inv = rows[0];
            doc.fontSize(10.5);
            doc.font('Helvetica-Bold').text('Invigilator Name: ', 40, doc.y, { continued: true }).font('Helvetica').text(inv.invigilator_name || inv.username);
            doc.font('Helvetica-Bold').text('Employee ID / Username: ', 40, doc.y + 4, { continued: true }).font('Helvetica').text(inv.username || '-');
            doc.font('Helvetica-Bold').text('Department: ', 40, doc.y + 4, { continued: true }).font('Helvetica').text(inv.department || '-');
            doc.moveDown(1);
        }

        doc.font('Helvetica').fontSize(10).text(
            'You are hereby appointed for examination invigilation duty as detailed below. Please report to the Chief Superintendent 30 minutes prior to the commencement of each exam.',
            { width: 515 }
        );
        doc.moveDown(0.8);

        const drawHeader = (yPos) => {
            doc.rect(40, yPos, 515, 22).fill('#f1f5f9').stroke();
            doc.fillColor('#111827').font('Helvetica-Bold').fontSize(9);
            doc.text('Date', 46, yPos + 7);
            doc.text('Time', 112, yPos + 7);
            doc.text('Subject', 192, yPos + 7);
            doc.text('Hall / Location', 345, yPos + 7);
            doc.text('Invigilator', 450, yPos + 7);
            doc.text('Seats', 525, yPos + 7);
        };

        let y = doc.y;
        drawHeader(y);
        y += 22;
        doc.font('Helvetica').fontSize(8.5);

        rows.forEach((r) => {
            if (y > 710) {
                doc.addPage();
                y = 40;
                drawHeader(y);
                y += 22;
                doc.font('Helvetica').fontSize(8.5);
            }
            doc.rect(40, y, 515, 24).stroke();
            doc.text(r.exam_date || '', 46, y + 7, { width: 62 });
            doc.text(`${r.start_time}-${r.end_time}`, 112, y + 7, { width: 76 });
            doc.text((r.subject_name || '').toUpperCase(), 192, y + 7, { width: 148 });
            doc.text(`${r.hall_name}${r.location ? ` (${r.location})` : ''}`, 345, y + 7, { width: 100 });
            doc.text(r.invigilator_name || r.username || '', 450, y + 7, { width: 72 });
            doc.text(String(r.student_count ?? 0), 525, y + 7, { width: 25 });
            y += 24;
        });

        doc.y = y + 35;
        doc.font('Helvetica-Bold').fontSize(10).text('INSTRUCTIONS FOR INVIGILATORS', 40, doc.y);
        doc.moveDown(0.4);
        doc.font('Helvetica').fontSize(9);
        [
            '1. Verify student identity cards, photos, and seat numbers against the visual seat map.',
            '2. Mark attendance accurately (Present/Absent) within the first 30 minutes of the exam.',
            '3. Ensure no unauthorized electronic devices or study materials are present in the hall.',
            '4. Submit a swap request via the portal in advance if unavailable due to an emergency.'
        ].forEach((line) => {
            doc.text(line, 40, doc.y, { width: 515 });
            doc.moveDown(0.35);
        });

        doc.moveDown(2);
        doc.font('Helvetica-Bold').text('Controller of Examinations', 390, doc.y, { align: 'center', width: 165 });
        doc.end();
    });
};

exports.getDutySwaps = (req, res) => {
    let sql = `
        SELECT ds.*,
               a.exam_id, a.hall_id, a.invigilator_id AS current_invigilator_id,
               e.subject_code, e.subject_name, e.exam_date, e.start_time, e.end_time,
               h.hall_name, h.location,
               req_u.name AS requester_name, req_u.username AS requester_username, req_u.department AS requester_dept,
               sug_u.name AS suggested_name, sug_u.username AS suggested_username,
               asg_u.name AS assigned_name, asg_u.username AS assigned_username
        FROM duty_swaps ds
        JOIN assignments a ON ds.assignment_id = a.id
        JOIN exams e ON a.exam_id = e.id
        JOIN halls h ON a.hall_id = h.id
        JOIN users req_u ON ds.requester_id = req_u.id
        LEFT JOIN users sug_u ON ds.suggested_invigilator_id = sug_u.id
        LEFT JOIN users asg_u ON ds.assigned_invigilator_id = asg_u.id
        WHERE 1=1
    `;
    const params = [];

    if (req.session.role === 'invigilator') {
        sql += ' AND (ds.requester_id = ? OR ds.suggested_invigilator_id = ? OR ds.assigned_invigilator_id = ?)';
        params.push(req.session.userId, req.session.userId, req.session.userId);
    }
    sql += " ORDER BY CASE ds.status WHEN 'Pending' THEN 1 ELSE 2 END, ds.created_at DESC, ds.id DESC";

    db.all(sql, params, (err, rows) => {
        if (err) return handleDbError(res, err, 'Failed to fetch duty swap requests');
        res.json(rows || []);
    });
};

async function getBusyInvigilatorMapForAssignment(assignmentRow) {
    const sameDateAssignments = await db.allAsync(
        `SELECT a.id AS assignment_id, a.invigilator_id, e.id AS exam_id,
                e.subject_name, e.exam_date, e.start_time, e.end_time, h.hall_name
         FROM assignments a
         JOIN exams e ON a.exam_id = e.id
         JOIN halls h ON a.hall_id = h.id
         WHERE e.exam_date = ? AND a.id != ?`,
        [assignmentRow.exam_date, assignmentRow.assignment_id]
    );

    const busyMap = new Map();
    for (const row of sameDateAssignments) {
        if (isTimeOverlap(assignmentRow, row)) {
            busyMap.set(row.invigilator_id, `${row.subject_name} (${row.hall_name}, ${row.start_time}–${row.end_time})`);
        }
    }
    return busyMap;
}

exports.getSwapCandidates = async (req, res) => {
    try {
        const swap = await db.getAsync(
            `SELECT ds.*, a.id AS assignment_id, a.exam_id, a.hall_id, a.invigilator_id AS current_invigilator_id,
                    e.subject_name, e.exam_date, e.start_time, e.end_time, h.hall_name,
                    u.name AS requester_name, u.username AS requester_username
             FROM duty_swaps ds
             JOIN assignments a ON ds.assignment_id = a.id
             JOIN exams e ON a.exam_id = e.id
             JOIN halls h ON a.hall_id = h.id
             JOIN users u ON ds.requester_id = u.id
             WHERE ds.id = ?`,
            [req.params.id]
        );
        if (!swap) return res.status(404).json({ error: 'Swap request not found.' });

        const [invigs, busyMap] = await Promise.all([
            db.allAsync("SELECT id, username, name, department FROM users WHERE role = 'invigilator' ORDER BY name ASC, username ASC"),
            getBusyInvigilatorMapForAssignment(swap)
        ]);

        const candidates = invigs
            .filter((u) => u.id !== swap.current_invigilator_id)
            .map((u) => ({
                ...u,
                busy: busyMap.has(u.id),
                busy_reason: busyMap.get(u.id) || null
            }));

        res.json({ swap, candidates });
    } catch (err) {
        handleDbError(res, err, 'Failed to load swap candidates');
    }
};

exports.requestDutySwap = async (req, res) => {
    const assignmentId = Number(req.body.assignment_id);
    const reason = cleanStr(req.body.reason);
    const suggestedId = req.body.suggested_invigilator_id ? Number(req.body.suggested_invigilator_id) : null;

    if (!assignmentId || !reason) {
        return res.status(400).json({ error: 'Assignment ID and reason are required.' });
    }

    try {
        const assignment = await db.getAsync('SELECT * FROM assignments WHERE id = ?', [assignmentId]);
        if (!assignment) return res.status(404).json({ error: 'Duty assignment not found.' });

        if (req.session.role === 'invigilator' && assignment.invigilator_id !== req.session.userId) {
            return res.status(403).json({ error: 'You can only request a swap for your own assigned duty.' });
        }

        const existingPending = await db.getAsync(
            "SELECT id FROM duty_swaps WHERE assignment_id = ? AND status = 'Pending'",
            [assignmentId]
        );
        if (existingPending) {
            return res.status(409).json({ error: 'A pending swap request already exists for this duty.' });
        }

        if (suggestedId) {
            if (suggestedId === assignment.invigilator_id) {
                return res.status(400).json({ error: 'You cannot suggest yourself as the replacement.' });
            }
            const peer = await db.getAsync("SELECT id FROM users WHERE id = ? AND role = 'invigilator'", [suggestedId]);
            if (!peer) return res.status(404).json({ error: 'Suggested replacement invigilator not found.' });
        }

        const result = await db.runAsync(
            'INSERT INTO duty_swaps (assignment_id, requester_id, suggested_invigilator_id, reason) VALUES (?, ?, ?, ?)',
            [assignmentId, assignment.invigilator_id, suggestedId, reason]
        );
        await logAudit(req, 'DUTY_SWAP_REQUESTED', `Requested swap #${result.lastID} for assignment #${assignmentId}`);
        res.status(201).json({ id: result.lastID, message: 'Duty swap request submitted to Admin.' });
    } catch (err) {
        handleDbError(res, err, 'Failed to submit duty swap request');
    }
};

exports.resolveDutySwap = async (req, res) => {
    const swapId = req.params.id;
    const action = cleanStr(req.body.action).toLowerCase();
    const adminNote = cleanStr(req.body.admin_note);
    const replacementId = req.body.replacement_invigilator_id ? Number(req.body.replacement_invigilator_id) : null;

    if (!['approve', 'reject'].includes(action)) {
        return res.status(400).json({ error: 'Action must be "approve" or "reject".' });
    }

    try {
        const swap = await db.getAsync(
            `SELECT ds.*, a.id AS assignment_id, a.exam_id, a.hall_id, a.invigilator_id AS current_invigilator_id,
                    e.subject_name, e.exam_date, e.start_time, e.end_time, h.hall_name
             FROM duty_swaps ds
             JOIN assignments a ON ds.assignment_id = a.id
             JOIN exams e ON a.exam_id = e.id
             JOIN halls h ON a.hall_id = h.id
             WHERE ds.id = ?`,
            [swapId]
        );
        if (!swap) return res.status(404).json({ error: 'Swap request not found.' });
        if (swap.status !== 'Pending') {
            return res.status(409).json({ error: `This swap request is already ${swap.status}.` });
        }

        if (action === 'reject') {
            await db.runAsync(
                "UPDATE duty_swaps SET status = 'Rejected', admin_note = ?, resolved_at = CURRENT_TIMESTAMP WHERE id = ?",
                [adminNote || 'Request declined by admin', swapId]
            );
            await logAudit(req, 'DUTY_SWAP_REJECTED', `Rejected duty swap #${swapId} for ${swap.subject_name} (${swap.hall_name})`);
            return res.json({ message: 'Duty swap request rejected.' });
        }

        // Approve flow: validate replacement & prevent invigilator double-booking
        const chosenId = replacementId || swap.suggested_invigilator_id;
        if (!chosenId) {
            return res.status(400).json({ error: 'Please select a replacement invigilator to approve.' });
        }
        if (chosenId === swap.current_invigilator_id) {
            return res.status(400).json({ error: 'Replacement must be a different invigilator.' });
        }

        const replacement = await db.getAsync(
            "SELECT id, username, name, email FROM users WHERE id = ? AND role = 'invigilator'",
            [chosenId]
        );
        if (!replacement) {
            return res.status(404).json({ error: 'Selected replacement invigilator not found.' });
        }

        const busyMap = await getBusyInvigilatorMapForAssignment(swap);
        if (busyMap.has(chosenId)) {
            return res.status(409).json({
                error: `Conflict: ${replacement.name || replacement.username} is already assigned to ${busyMap.get(chosenId)}.`
            });
        }

        await db.runAsync('BEGIN TRANSACTION');
        await db.runAsync(
            "UPDATE assignments SET invigilator_id = ?, checkin_status = 'Pending', checked_in_at = NULL, checkin_note = '' WHERE id = ?",
            [chosenId, swap.assignment_id]
        );
        await db.runAsync(
            "UPDATE duty_swaps SET status = 'Approved', assigned_invigilator_id = ?, admin_note = ?, resolved_at = CURRENT_TIMESTAMP WHERE id = ?",
            [chosenId, adminNote || 'Approved and reassigned', swapId]
        );
        await db.runAsync('COMMIT');
        await logAudit(req, 'DUTY_SWAP_APPROVED', `Approved duty swap #${swapId} and reassigned ${swap.subject_name} (${swap.hall_name}) to ${replacement.name || replacement.username}`);

        // Non-blocking notification to new invigilator
        sendInvigilatorNotifications([{
            email: replacement.email,
            name: replacement.name || replacement.username,
            hall_name: swap.hall_name,
            subject_name: swap.subject_name,
            exam_date: swap.exam_date,
            start_time: swap.start_time,
            end_time: swap.end_time
        }]).catch((e) => console.error('Swap email error:', e.message));

        res.json({
            message: `Duty swap approved and reassigned to ${replacement.name || replacement.username}.`,
            assigned_invigilator: replacement.name || replacement.username
        });
    } catch (err) {
        await db.runAsync('ROLLBACK').catch(() => {});
        handleDbError(res, err, 'Failed to resolve duty swap');
    }
};


/* ===========================
   PHASE 3: QR PASS, QR CHECK-IN & ANALYTICS
   =========================== */

exports.getStudentQrPass = async (req, res) => {
    const targetStudentId = (req.session.role === 'admin' && req.query.student_id)
        ? req.query.student_id
        : (req.session.role === 'student' ? req.session.userId : null);

    if (!targetStudentId) {
        return res.status(400).json({ error: 'Student ID is required.' });
    }

    try {
        const student = await db.getAsync(
            'SELECT id, roll_no, name, department, section FROM students WHERE id = ?',
            [targetStudentId]
        );
        if (!student) return res.status(404).json({ error: 'Student not found.' });

        const token = createQrToken(student.id, student.roll_no);
        const qrDataUrl = await generateQrDataUrl(token);
        res.json({
            token,
            qr_data_url: qrDataUrl,
            roll_no: student.roll_no,
            name: student.name,
            department: student.department,
            section: student.section
        });
    } catch (err) {
        handleDbError(res, err, 'Failed to generate QR pass');
    }
};

exports.qrCheckInAttendance = async (req, res) => {
    const rawInput = cleanStr(req.body.token || req.body.roll_no);
    const examId = req.body.exam_id ? Number(req.body.exam_id) : null;
    const action = cleanStr(req.body.action || 'present').toLowerCase();
    const allowRollFallback = req.body.allow_roll_fallback !== false;

    if (!rawInput) {
        return res.status(400).json({ error: 'QR token or Roll Number is required.' });
    }
    if (!['verify', 'present', 'absent'].includes(action)) {
        return res.status(400).json({ error: 'Action must be verify, present, or absent.' });
    }

    try {
        let student = null;
        let verifiedBy = 'QR Signature';

        if (rawInput.startsWith(`${TOKEN_PREFIX}.`)) {
            const verification = verifyQrToken(rawInput);
            if (!verification.valid) {
                await logAudit(req, 'QR_CHECKIN_FAILED', `Rejected QR scan: ${verification.error}`);
                return res.status(400).json({ error: verification.error });
            }
            student = await db.getAsync(
                'SELECT id, roll_no, name, father_name, department, section, year_semester, photo_path FROM students WHERE id = ? AND UPPER(roll_no) = ?',
                [verification.studentId, verification.rollNo]
            );
        } else if (allowRollFallback) {
            verifiedBy = 'Manual Roll No';
            student = await db.getAsync(
                'SELECT id, roll_no, name, father_name, department, section, year_semester, photo_path FROM students WHERE UPPER(roll_no) = ?',
                [rawInput.toUpperCase()]
            );
        } else {
            await logAudit(req, 'QR_CHECKIN_FAILED', 'Rejected malformed QR token format');
            return res.status(400).json({ error: 'Invalid QR token format.' });
        }

        if (!student) {
            await logAudit(req, 'QR_CHECKIN_FAILED', `Unmatched QR/Roll scan (${verifiedBy})`);
            return res.status(404).json({ error: 'No matching student found for this QR code / Roll Number.' });
        }

        let sql = `
            SELECT s.id AS seating_id, s.exam_id, s.hall_id, s.seat_number, s.attendance,
                   h.hall_name, h.location,
                   e.subject_code, e.subject_name, e.exam_date, e.start_time, e.end_time,
                   a.invigilator_id
            FROM seating s
            JOIN halls h ON s.hall_id = h.id
            JOIN exams e ON s.exam_id = e.id
            LEFT JOIN assignments a ON (a.exam_id = s.exam_id AND a.hall_id = s.hall_id)
            WHERE s.student_id = ?
        `;
        const params = [student.id];
        if (examId) {
            sql += ' AND s.exam_id = ?';
            params.push(examId);
        }
        sql += ' ORDER BY e.exam_date ASC, e.start_time ASC';

        const seatingRows = await db.allAsync(sql, params);
        if (seatingRows.length === 0) {
            return res.status(404).json({
                error: examId
                    ? `${student.name} (${student.roll_no}) is not seated for the selected exam.`
                    : `${student.name} (${student.roll_no}) has no seating allocations yet.`,
                student
            });
        }

        // If no exam_id was chosen and student has multiple exams, return options so invigilator picks the active exam
        if (!examId && seatingRows.length > 1) {
            return res.json({
                verified: true,
                verified_by: verifiedBy,
                needs_exam_selection: true,
                message: `${student.name} (${student.roll_no}) is seated in ${seatingRows.length} exams. Select the exam to mark attendance.`,
                student,
                seating_options: seatingRows
            });
        }

        const activeSeating = seatingRows[0];
        let hallMismatchWarning = null;
        if (req.session.role === 'invigilator') {
            const myExamAssigns = await db.allAsync(
                'SELECT hall_id FROM assignments WHERE exam_id = ? AND invigilator_id = ?',
                [activeSeating.exam_id, req.session.userId]
            );
            if (myExamAssigns.length > 0 && !myExamAssigns.some((a) => a.hall_id === activeSeating.hall_id)) {
                hallMismatchWarning = `Notice: ${student.roll_no} is seated in ${activeSeating.hall_name} (not your assigned hall).`;
            }
        }

        let markedStatus = activeSeating.attendance;
        if (action === 'present' || action === 'absent') {
            markedStatus = action === 'present' ? 'Present' : 'Absent';
            await db.runAsync('UPDATE seating SET attendance = ? WHERE id = ?', [markedStatus, activeSeating.seating_id]);
            activeSeating.attendance = markedStatus;
            await logAudit(req, 'QR_CHECKIN', `${verifiedBy}: marked ${student.roll_no} as ${markedStatus} for ${activeSeating.subject_name} (${activeSeating.seat_number})`);
        } else {
            await logAudit(req, 'QR_CHECKIN', `${verifiedBy}: verified ${student.roll_no} for ${activeSeating.subject_name} (${activeSeating.seat_number})`);
        }

        res.json({
            verified: true,
            verified_by: verifiedBy,
            needs_exam_selection: false,
            marked_status: markedStatus,
            hall_mismatch_warning: hallMismatchWarning,
            message: action === 'verify'
                ? `Verified ${student.name} (${student.roll_no}) — Seat ${activeSeating.seat_number}.`
                : `${student.name} (${student.roll_no}) marked ${markedStatus} in ${activeSeating.hall_name} (${activeSeating.seat_number}).`,
            student,
            seating: activeSeating
        });
    } catch (err) {
        handleDbError(res, err, 'QR attendance check-in failed');
    }
};

exports.getAnalytics = async (req, res) => {
    try {
        const [
            totals,
            attendanceByExam,
            hallUtilization,
            departmentBreakdown,
            gradeRows,
            resultAgg,
            queryAgg,
            swapAgg
        ] = await Promise.all([
            db.getAsync(`
                SELECT
                    (SELECT COUNT(*) FROM students) AS total_students,
                    (SELECT COUNT(*) FROM exams) AS total_exams,
                    (SELECT COUNT(*) FROM halls) AS total_halls,
                    (SELECT COALESCE(SUM(capacity), 0) FROM halls) AS total_capacity,
                    (SELECT COUNT(*) FROM seating) AS total_seated,
                    (SELECT COUNT(*) FROM seating WHERE attendance = 'Present') AS total_present,
                    (SELECT COUNT(*) FROM seating WHERE attendance = 'Absent') AS total_absent
            `),
            db.allAsync(`
                SELECT e.id AS exam_id, e.subject_code, e.subject_name, e.exam_date,
                       COUNT(s.id) AS total,
                       SUM(CASE WHEN s.attendance = 'Present' THEN 1 ELSE 0 END) AS present,
                       SUM(CASE WHEN s.attendance = 'Absent' THEN 1 ELSE 0 END) AS absent,
                       SUM(CASE WHEN s.attendance IS NULL OR s.attendance = 'Not Marked' THEN 1 ELSE 0 END) AS not_marked
                FROM exams e
                LEFT JOIN seating s ON s.exam_id = e.id
                GROUP BY e.id
                ORDER BY e.exam_date ASC, e.start_time ASC
            `),
            db.allAsync(`
                SELECT h.id AS hall_id, h.hall_name, h.capacity,
                       COALESCE(MAX(sub.cnt), 0) AS max_seated
                FROM halls h
                LEFT JOIN (
                    SELECT hall_id, exam_id, COUNT(*) AS cnt
                    FROM seating
                    GROUP BY hall_id, exam_id
                ) sub ON sub.hall_id = h.id
                GROUP BY h.id
                ORDER BY h.hall_name ASC
            `),
            db.allAsync(`
                SELECT UPPER(COALESCE(NULLIF(TRIM(st.department), ''), 'GENERAL')) AS department,
                       COUNT(DISTINCT st.id) AS student_count,
                       SUM(CASE WHEN s.attendance = 'Present' THEN 1 ELSE 0 END) AS present_count,
                       SUM(CASE WHEN s.attendance = 'Absent' THEN 1 ELSE 0 END) AS absent_count
                FROM students st
                LEFT JOIN seating s ON s.student_id = st.id
                GROUP BY UPPER(COALESCE(NULLIF(TRIM(st.department), ''), 'GENERAL'))
                ORDER BY student_count DESC, department ASC
            `),
            db.allAsync(`
                SELECT UPPER(COALESCE(NULLIF(TRIM(grade), ''), 'N/A')) AS grade, COUNT(*) AS count
                FROM results
                GROUP BY UPPER(COALESCE(NULLIF(TRIM(grade), ''), 'N/A'))
            `),
            db.getAsync(`
                SELECT COUNT(*) AS total_results,
                       ROUND(AVG(marks), 1) AS avg_marks,
                       SUM(CASE WHEN marks >= 40 THEN 1 ELSE 0 END) AS pass_count,
                       SUM(CASE WHEN marks < 40 THEN 1 ELSE 0 END) AS fail_count
                FROM results
            `),
            db.getAsync(`
                SELECT COUNT(*) AS total_queries,
                       SUM(CASE WHEN status = 'Pending' THEN 1 ELSE 0 END) AS pending,
                       SUM(CASE WHEN status = 'Resolved' THEN 1 ELSE 0 END) AS resolved
                FROM queries
            `),
            db.getAsync(`
                SELECT SUM(CASE WHEN status = 'Pending' THEN 1 ELSE 0 END) AS pending,
                       SUM(CASE WHEN status = 'Approved' THEN 1 ELSE 0 END) AS approved,
                       SUM(CASE WHEN status = 'Rejected' THEN 1 ELSE 0 END) AS rejected
                FROM duty_swaps
            `)
        ]);

        const markedTotal = Number(totals.total_present || 0) + Number(totals.total_absent || 0);
        const overallAttendanceRate = markedTotal > 0
            ? Math.round((Number(totals.total_present || 0) / markedTotal) * 1000) / 10
            : 0;

        const totalResults = Number(resultAgg?.total_results || 0);
        const passRate = totalResults > 0
            ? Math.round((Number(resultAgg.pass_count || 0) / totalResults) * 1000) / 10
            : 0;

        const totalQueries = Number(queryAgg?.total_queries || 0);
        const queryResolutionRate = totalQueries > 0
            ? Math.round((Number(queryAgg.resolved || 0) / totalQueries) * 1000) / 10
            : 0;

        const hallUtilData = hallUtilization.map((h) => ({
            ...h,
            utilization_pct: h.capacity > 0 ? Math.min(100, Math.round((Number(h.max_seated || 0) / h.capacity) * 100)) : 0
        }));

        const gradeOrder = ['O', 'A+', 'A', 'B+', 'B', 'C', 'F'];
        const gradeMap = new Map(gradeRows.map((r) => [r.grade, r.count]));
        const orderedGrades = [];
        gradeOrder.forEach((g) => {
            if (gradeMap.has(g)) {
                orderedGrades.push({ grade: g, count: gradeMap.get(g) });
                gradeMap.delete(g);
            }
        });
        for (const [g, count] of gradeMap.entries()) {
            orderedGrades.push({ grade: g, count });
        }

        res.json({
            summary: {
                total_students: totals.total_students || 0,
                total_exams: totals.total_exams || 0,
                total_halls: totals.total_halls || 0,
                total_capacity: totals.total_capacity || 0,
                total_seated: totals.total_seated || 0,
                overall_attendance_rate: overallAttendanceRate,
                avg_marks: resultAgg?.avg_marks ?? 0,
                pass_rate: passRate,
                total_results: totalResults,
                total_queries: totalQueries,
                resolved_queries: queryAgg?.resolved || 0,
                query_resolution_rate: queryResolutionRate
            },
            attendance_by_exam: attendanceByExam,
            hall_utilization: hallUtilData,
            department_breakdown: departmentBreakdown,
            grade_distribution: orderedGrades,
            result_pass_fail: {
                pass: resultAgg?.pass_count || 0,
                fail: resultAgg?.fail_count || 0
            },
            query_breakdown: {
                pending: queryAgg?.pending || 0,
                resolved: queryAgg?.resolved || 0
            },
            swap_breakdown: {
                pending: swapAgg?.pending || 0,
                approved: swapAgg?.approved || 0,
                rejected: swapAgg?.rejected || 0
            }
        });
    } catch (err) {
        handleDbError(res, err, 'Failed to compute analytics');
    }
};


/* ===========================
   PHASE 4: AUDIT LOGS (Read-Only Admin Viewer)
   =========================== */

exports.getAuditLogs = async (req, res) => {
    const search = cleanStr(req.query.search).toLowerCase();
    const role = cleanStr(req.query.role);
    const action = cleanStr(req.query.action).toUpperCase();

    let whereSql = 'WHERE 1=1';
    const params = [];

    if (role) {
        whereSql += ' AND LOWER(role) = ?';
        params.push(role.toLowerCase());
    }
    if (action) {
        whereSql += ' AND UPPER(action) = ?';
        params.push(action);
    }
    if (search) {
        const like = `%${search}%`;
        whereSql += ' AND (LOWER(user_identifier) LIKE ? OR LOWER(action) LIKE ? OR LOWER(description) LIKE ? OR LOWER(role) LIKE ?)';
        params.push(like, like, like, like);
    }

    try {
        const pg = getPaginationParams({ ...req.query, paginated: '1' });
        const [countRow, rows, actionRows] = await Promise.all([
            db.getAsync(`SELECT COUNT(*) AS total FROM audit_logs ${whereSql}`, params),
            db.allAsync(
                `SELECT id, user_id, user_identifier, role, action, description, ip_address, created_at
                 FROM audit_logs ${whereSql}
                 ORDER BY id DESC
                 LIMIT ? OFFSET ?`,
                [...params, pg.limit, pg.offset]
            ),
            db.allAsync('SELECT DISTINCT action FROM audit_logs ORDER BY action ASC')
        ]);

        const total = Number(countRow?.total || 0);
        res.json({
            data: rows,
            actions: actionRows.map((r) => r.action),
            pagination: {
                page: pg.page,
                limit: pg.limit,
                total,
                totalPages: Math.max(1, Math.ceil(total / pg.limit))
            }
        });
    } catch (err) {
        handleDbError(res, err, 'Failed to fetch audit logs');
    }
};
