const db = require('../database/db');
const bcrypt = require('bcrypt');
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

const SALT_ROUNDS = 10;
const BASE_URL = (process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/+$/, '');
const uploadsRoot = path.resolve(__dirname, '../public/uploads');

let cronTask = null;

// --- HELPERS ---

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
   AUTHENTICATION LOGIC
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

    db.get(query, params, (err, user) => {
        if (err) return handleDbError(res, err, 'Database error');
        if (!user) return res.status(401).json({ error: 'Invalid credentials or role.' });

        bcrypt.compare(password, user.password, (cmpErr, match) => {
            if (cmpErr) return res.status(500).json({ error: 'Authentication error.' });
            if (!match) return res.status(401).json({ error: 'Invalid credentials or role.' });

            // Regenerate session ID to prevent session fixation
            req.session.regenerate((regenErr) => {
                if (regenErr) return res.status(500).json({ error: 'Session error.' });
                req.session.userId = user.id;
                req.session.role = role;
                req.session.username = user.name || user.username || user.roll_no;
                req.session.save(() => {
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
                (err) => {
                    if (err) {
                        if (err.message.includes('UNIQUE')) {
                            return res.status(409).json({ error: 'A student with this Roll Number already exists.' });
                        }
                        return handleDbError(res, err, 'Student registration failed');
                    }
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
                (err) => {
                    if (err) {
                        if (err.message.includes('UNIQUE')) {
                            return res.status(409).json({ error: 'An invigilator with this Employee ID already exists.' });
                        }
                        return handleDbError(res, err, 'Invigilator registration failed');
                    }
                    res.status(201).json({ message: 'Invigilator account created successfully!' });
                }
            );
        }
    });
};

exports.logout = (req, res) => {
    req.session.destroy((err) => {
        if (err) return res.status(500).json({ error: 'Logout failed.' });
        res.clearCookie('ehms.sid');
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
        res.json({
            loggedIn: true,
            role: req.session.role,
            username: req.session.username,
            id: req.session.userId
        });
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
        res.json({ message: 'Password updated successfully.' });
    } catch (err) {
        handleDbError(res, err, 'Failed to update password');
    }
};

/* ===========================
   DASHBOARD STATS
   =========================== */

exports.getStats = async (req, res) => {
    try {
        const [students, exams, halls, invigilators, seating, pendingQueries, results] = await Promise.all([
            db.getAsync('SELECT COUNT(*) AS count FROM students'),
            db.getAsync('SELECT COUNT(*) AS count FROM exams'),
            db.getAsync('SELECT COUNT(*) AS count, COALESCE(SUM(capacity), 0) AS total_capacity FROM halls'),
            db.getAsync("SELECT COUNT(*) AS count FROM users WHERE role = 'invigilator'"),
            db.getAsync('SELECT COUNT(*) AS count FROM seating'),
            db.getAsync("SELECT COUNT(*) AS count FROM queries WHERE status = 'Pending'"),
            db.getAsync('SELECT COUNT(*) AS count FROM results')
        ]);

        res.json({
            students: students.count,
            exams: exams.count,
            halls: halls.count,
            total_capacity: halls.total_capacity,
            invigilators: invigilators.count,
            seating_allocations: seating.count,
            pending_queries: pendingQueries.count,
            results: results.count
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

exports.getExams = (req, res) => {
    db.all(
        `SELECT e.*,
                (SELECT COUNT(*) FROM seating s WHERE s.exam_id = e.id) AS seated_count,
                (SELECT COUNT(*) FROM assignments a WHERE a.exam_id = e.id) AS assigned_halls_count
         FROM exams e
         ORDER BY e.exam_date ASC, e.start_time ASC`,
        [],
        (err, rows) => {
            if (err) return handleDbError(res, err, 'Failed to fetch exams');
            res.json(rows);
        }
    );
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
        res.json({ message: 'Exam updated successfully.' });
    } catch (err) {
        handleDbError(res, err, 'Failed to update exam');
    }
};

exports.deleteExam = async (req, res) => {
    const id = req.params.id;
    try {
        await db.runAsync('BEGIN TRANSACTION');
        await db.runAsync('DELETE FROM seating WHERE exam_id = ?', [id]);
        await db.runAsync('DELETE FROM assignments WHERE exam_id = ?', [id]);
        await db.runAsync('DELETE FROM results WHERE exam_id = ?', [id]);
        const result = await db.runAsync('DELETE FROM exams WHERE id = ?', [id]);
        await db.runAsync('COMMIT');
        if (result.changes === 0) return res.status(404).json({ error: 'Exam not found.' });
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

exports.getHalls = (req, res) => {
    db.all('SELECT * FROM halls ORDER BY hall_name ASC', [], (err, rows) => {
        if (err) return handleDbError(res, err, 'Failed to fetch halls');
        const enriched = rows.map((h) => {
            const dims = computeHallDimensions(h);
            return { ...h, effective_rows: dims.rows, effective_cols: dims.cols };
        });
        res.json(enriched);
    });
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
        function (err) {
            if (err) {
                if (err.message.includes('UNIQUE')) {
                    return res.status(409).json({ error: 'A hall with this name already exists.' });
                }
                return handleDbError(res, err, 'Failed to add hall');
            }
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
        function (err) {
            if (err) {
                if (err.message.includes('UNIQUE')) {
                    return res.status(409).json({ error: 'A hall with this name already exists.' });
                }
                return handleDbError(res, err, 'Failed to update hall');
            }
            if (this.changes === 0) return res.status(404).json({ error: 'Hall not found.' });
            res.json({ message: 'Hall updated successfully.' });
        }
    );
};

exports.deleteHall = async (req, res) => {
    const id = req.params.id;
    try {
        await db.runAsync('BEGIN TRANSACTION');
        await db.runAsync('DELETE FROM seating WHERE hall_id = ?', [id]);
        await db.runAsync('DELETE FROM assignments WHERE hall_id = ?', [id]);
        const result = await db.runAsync('DELETE FROM halls WHERE id = ?', [id]);
        await db.runAsync('COMMIT');
        if (result.changes === 0) return res.status(404).json({ error: 'Hall not found.' });
        res.json({ message: 'Hall deleted successfully.' });
    } catch (err) {
        await db.runAsync('ROLLBACK').catch(() => {});
        handleDbError(res, err, 'Failed to delete hall');
    }
};

/* ===========================
   STUDENT MANAGEMENT
   =========================== */

exports.getStudents = (req, res) => {
    db.all(
        'SELECT id, roll_no, name, father_name, department, section, year_semester, email, photo_path, signature_path FROM students ORDER BY roll_no ASC',
        [],
        (err, rows) => {
            if (err) return handleDbError(res, err, 'Failed to fetch students');
            res.json(rows);
        }
    );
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
            function (err) {
                if (err) {
                    if (err.message.includes('UNIQUE')) {
                        return res.status(409).json({ error: 'A student with this Roll Number already exists.' });
                    }
                    return handleDbError(res, err, 'Failed to add student');
                }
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
        function (err) {
            if (err) {
                if (err.message.includes('UNIQUE')) {
                    return res.status(409).json({ error: 'Another student already uses this Roll Number.' });
                }
                return handleDbError(res, err, 'Failed to update student');
            }
            if (this.changes === 0) return res.status(404).json({ error: 'Student not found.' });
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
        const student = await db.getAsync('SELECT photo_path, signature_path FROM students WHERE id = ?', [id]);
        if (!student) return res.status(404).json({ error: 'Student not found.' });

        await db.runAsync('BEGIN TRANSACTION');
        await db.runAsync('DELETE FROM seating WHERE student_id = ?', [id]);
        await db.runAsync('DELETE FROM results WHERE student_id = ?', [id]);
        await db.runAsync('DELETE FROM queries WHERE student_id = ?', [id]);
        await db.runAsync('DELETE FROM students WHERE id = ?', [id]);
        await db.runAsync('COMMIT');

        safeUnlinkUpload(student.photo_path);
        safeUnlinkUpload(student.signature_path);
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
        res.json({ message: 'Signature uploaded successfully.', path: filePath });
    } catch (err) {
        safeUnlinkUpload(filePath);
        handleDbError(res, err, 'Signature upload failed');
    }
};

/* ===========================
   INVIGILATOR MANAGEMENT
   =========================== */

exports.getInvigilators = (req, res) => {
    db.all(
        "SELECT id, username, name, department, email, contact, phone FROM users WHERE role = 'invigilator' ORDER BY name ASC, username ASC",
        [],
        (err, rows) => {
            if (err) return handleDbError(res, err, 'Failed to fetch invigilators');
            res.json(rows);
        }
    );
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
            function (err) {
                if (err) {
                    if (err.message.includes('UNIQUE')) {
                        return res.status(409).json({ error: 'An invigilator with this username already exists.' });
                    }
                    return handleDbError(res, err, 'Failed to add invigilator');
                }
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
        function (err) {
            if (err) {
                if (err.message.includes('UNIQUE')) {
                    return res.status(409).json({ error: 'Another user already uses this username.' });
                }
                return handleDbError(res, err, 'Failed to update invigilator');
            }
            if (this.changes === 0) return res.status(404).json({ error: 'Invigilator not found.' });
            res.json({ message: 'Invigilator updated successfully.' });
        }
    );
};

exports.deleteInvigilator = async (req, res) => {
    const id = req.params.id;
    try {
        await db.runAsync('BEGIN TRANSACTION');
        await db.runAsync('DELETE FROM assignments WHERE invigilator_id = ?', [id]);
        const result = await db.runAsync("DELETE FROM users WHERE id = ? AND role = 'invigilator'", [id]);
        await db.runAsync('COMMIT');
        if (result.changes === 0) return res.status(404).json({ error: 'Invigilator not found.' });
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
               e.subject_code, e.subject_name, e.exam_date, e.start_time, e.end_time,
               h.hall_name, h.location, h.capacity,
               u.name AS invigilator_name, u.username AS invigilator_username, u.department AS invigilator_dept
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
    sql += ' ORDER BY e.exam_date ASC, e.start_time ASC, h.hall_name ASC';

    db.all(sql, params, (err, rows) => {
        if (err) return handleDbError(res, err, 'Failed to fetch assignments');
        res.json(rows);
    });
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
        const seatRes = await db.runAsync('DELETE FROM seating WHERE exam_id = ?', [examId]);
        await db.runAsync('DELETE FROM assignments WHERE exam_id = ?', [examId]);
        await db.runAsync('COMMIT');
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
                    <h2 style="color:#1e3a8a; margin-bottom:8px;">Exam Seating Details</h2>
                    <p>Dear <strong>${escapeHtml(e.student_name || 'Candidate')}</strong>,</p>
                    <p><strong>Exam Subject:</strong> ${escapeHtml(e.subject_name)}<br>
                    <strong>Exam Date:</strong> ${escapeHtml(e.exam_date)}<br>
                    <strong>Time:</strong> ${escapeHtml(e.start_time)} – ${escapeHtml(e.end_time)}<br>
                    <strong>Exam Hall:</strong> ${escapeHtml(e.hall_name)}<br>
                    <strong>Seat Number:</strong> ${escapeHtml(e.seat_number)}<br>
                    <strong>Invigilator:</strong> ${escapeHtml(e.teacher_name || 'TBA')}<br>
                    <strong>Roll Number:</strong> ${escapeHtml(e.roll_no)}</p>
                    <p>Please arrive 15 minutes before the exam starts and bring your ID card and hall ticket.</p>
                    <p><a href="${BASE_URL}/html/auth.html" style="background:#1e3a8a;color:#fff;padding:10px 20px;text-decoration:none;border-radius:6px;display:inline-block;">Open Student Portal</a></p>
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
                html: `<div style="font-family: Arial, sans-serif; line-height: 1.6; color: #1f2937; max-width: 600px; border-top: 4px solid #1e3a8a; padding-top: 16px;">
                    <p>Dear <strong>${escapeHtml(t.name)}</strong>,</p>
                    <p>You have been assigned invigilation duty for the upcoming examination.</p>
                    <div style="background:#f8fafc;padding:16px;border-radius:10px;margin:16px 0;">
                        <p style="margin:4px 0;"><strong>Exam:</strong> ${escapeHtml(t.subject_name)}</p>
                        <p style="margin:4px 0;"><strong>Date:</strong> ${escapeHtml(t.exam_date)}</p>
                        <p style="margin:4px 0;"><strong>Time:</strong> ${escapeHtml(t.start_time)} – ${escapeHtml(t.end_time)}</p>
                        <p style="margin:4px 0;"><strong>Assigned Hall:</strong> <span style="color:#1e3a8a;font-weight:bold;">${escapeHtml(t.hall_name)}</span></p>
                    </div>
                    <p>Please arrive 30 minutes prior to the start time to oversee seating and attendance.</p>
                    <p><a href="${BASE_URL}/html/auth.html" style="background:#1e3a8a;color:#fff;padding:10px 20px;text-decoration:none;border-radius:6px;display:inline-block;">Open Invigilator Portal</a></p>
                </div>`
            });
        } catch (err) {
            console.error(`Failed to send email to invigilator ${t.email}:`, err.message);
        }
    }
}

exports.getSeating = (req, res) => {
    const { student_id, exam_id, hall_id, department } = req.query;

    let sql = `
        SELECT s.id AS seating_id, s.exam_id, s.student_id, s.hall_id,
               s.seat_number, s.seat_row, s.seat_col, s.attendance,
               st.name AS student_name, st.roll_no, st.department, st.photo_path,
               h.hall_name, h.location AS hall_location,
               e.subject_code, e.subject_name, e.exam_date, e.start_time, e.end_time,
               u.name AS teacher_name
        FROM seating s
        JOIN students st ON s.student_id = st.id
        JOIN halls h ON s.hall_id = h.id
        JOIN exams e ON s.exam_id = e.id
        LEFT JOIN assignments a ON (a.exam_id = s.exam_id AND a.hall_id = s.hall_id)
        LEFT JOIN users u ON a.invigilator_id = u.id
        WHERE 1=1
    `;
    const params = [];

    // Enforce RBAC: students can ONLY view their own seating rows
    if (req.session.role === 'student') {
        sql += ' AND s.student_id = ?';
        params.push(req.session.userId);
    } else if (student_id) {
        sql += ' AND s.student_id = ?';
        params.push(student_id);
    }

    if (exam_id) {
        sql += ' AND s.exam_id = ?';
        params.push(exam_id);
    }
    if (hall_id) {
        sql += ' AND s.hall_id = ?';
        params.push(hall_id);
    }
    if (department) {
        sql += ' AND st.department = ?';
        params.push(cleanStr(department).toUpperCase());
    }

    sql += ' ORDER BY e.exam_date ASC, h.hall_name ASC, st.roll_no ASC';

    db.all(sql, params, (err, rows) => {
        if (err) return handleDbError(res, err, 'Failed to fetch seating');
        res.json(rows);
    });
};

exports.updateAttendance = (req, res) => {
    const seatingId = req.body.seating_id;
    const status = cleanStr(req.body.status);
    if (!seatingId || !['Present', 'Absent', 'Not Marked'].includes(status)) {
        return res.status(400).json({ error: 'Valid seating_id and status (Present, Absent, or Not Marked) are required.' });
    }

    db.run('UPDATE seating SET attendance = ? WHERE id = ?', [status, seatingId], function (err) {
        if (err) return handleDbError(res, err, 'Failed to update attendance');
        if (this.changes === 0) return res.status(404).json({ error: 'Seating record not found.' });
        res.json({ message: `Attendance marked as ${status}.` });
    });
};

/* ===========================
   RESULTS
   =========================== */

exports.getResults = (req, res) => {
    let sql = `
        SELECT r.id, r.student_id, r.exam_id, r.marks, r.grade, r.remarks,
               st.roll_no, st.name AS student_name, st.department,
               e.subject_code, e.subject_name, e.exam_date
        FROM results r
        JOIN exams e ON r.exam_id = e.id
        JOIN students st ON r.student_id = st.id
        WHERE 1=1
    `;
    const params = [];

    if (req.session.role === 'student') {
        sql += ' AND r.student_id = ?';
        params.push(req.session.userId);
    } else if (req.query.student_id) {
        sql += ' AND r.student_id = ?';
        params.push(req.query.student_id);
    }
    if (req.query.exam_id) {
        sql += ' AND r.exam_id = ?';
        params.push(req.query.exam_id);
    }
    sql += ' ORDER BY e.exam_date DESC, st.roll_no ASC';

    db.all(sql, params, (err, rows) => {
        if (err) return handleDbError(res, err, 'Failed to fetch results');
        res.json(rows || []);
    });
};

exports.addResult = (req, res) => {
    const studentId = req.body.student_id;
    const examId = req.body.exam_id;
    const marks = Number(req.body.marks);
    const grade = cleanStr(req.body.grade).toUpperCase();
    const remarks = cleanStr(req.body.remarks);

    if (!studentId || !examId || Number.isNaN(marks) || marks < 0 || marks > 100) {
        return res.status(400).json({ error: 'Student, Exam, and Marks (0–100) are required.' });
    }

    db.run(
        `INSERT INTO results (student_id, exam_id, marks, grade, remarks)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(student_id, exam_id) DO UPDATE SET
            marks = excluded.marks,
            grade = excluded.grade,
            remarks = excluded.remarks`,
        [studentId, examId, marks, grade, remarks],
        (err) => {
            if (err) return handleDbError(res, err, 'Failed to publish result');
            res.json({ message: 'Result published successfully.' });
        }
    );
};

exports.deleteResult = (req, res) => {
    db.run('DELETE FROM results WHERE id = ?', [req.params.id], function (err) {
        if (err) return handleDbError(res, err, 'Failed to delete result');
        if (this.changes === 0) return res.status(404).json({ error: 'Result not found.' });
        res.json({ message: 'Result deleted successfully.' });
    });
};

/* ===========================
   HELP DESK QUERIES
   =========================== */

exports.getQueries = (req, res) => {
    let sql = `
        SELECT q.*, st.name AS student_name, st.roll_no, st.department
        FROM queries q
        JOIN students st ON q.student_id = st.id
    `;
    const params = [];
    if (req.session.role === 'student') {
        sql += ' WHERE q.student_id = ?';
        params.push(req.session.userId);
    }
    sql += ' ORDER BY q.created_at DESC';

    db.all(sql, params, (err, rows) => {
        if (err) return handleDbError(res, err, 'Failed to fetch queries');
        res.json(rows || []);
    });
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
        function (err) {
            if (err) return handleDbError(res, err, 'Failed to submit query');
            res.status(201).json({ id: this.lastID, message: 'Query submitted successfully.' });
        }
    );
};

exports.resolveQuery = (req, res) => {
    const response = cleanStr(req.body.response);
    if (!response) return res.status(400).json({ error: 'Response text is required.' });

    db.run(
        "UPDATE queries SET response = ?, status = 'Resolved' WHERE id = ?",
        [response, req.params.id],
        function (err) {
            if (err) return handleDbError(res, err, 'Failed to resolve query');
            if (this.changes === 0) return res.status(404).json({ error: 'Query not found.' });
            res.json({ message: 'Query resolved successfully.' });
        }
    );
};

exports.deleteQuery = (req, res) => {
    db.run('DELETE FROM queries WHERE id = ?', [req.params.id], function (err) {
        if (err) return handleDbError(res, err, 'Failed to delete query');
        if (this.changes === 0) return res.status(404).json({ error: 'Query not found.' });
        res.json({ message: 'Query deleted successfully.' });
    });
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

    db.all(sql, params, (err, rows) => {
        if (err) return handleDbError(res, err, 'Failed to export CSV');
        const headers = ['Roll No', 'Student Name', 'Department', 'Subject Code', 'Subject', 'Date', 'Start', 'End', 'Hall', 'Seat No', 'Attendance'];
        const lines = [headers.join(',')];
        rows.forEach((r) => {
            lines.push([
                r.roll_no, r.student_name, r.department, r.subject_code, r.subject_name,
                r.exam_date, r.start_time, r.end_time, r.hall_name, r.seat_number, r.attendance
            ].map(escapeCsvCell).join(','));
        });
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

    db.all(sql, params, (err, rows) => {
        if (err) return handleDbError(res, err, 'Failed to generate PDF');
        if (!rows || rows.length === 0) return res.status(404).send('No seating records found for the selected filters.');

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

exports.exportHallTicketPDF = (req, res) => {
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

    db.all(query, [targetStudentId], (err, rows) => {
        if (err) return handleDbError(res, err, 'Failed to generate hall ticket');
        if (!rows || rows.length === 0) return res.status(404).send('No hall ticket found yet. Seating may not be generated.');

        const doc = new PDFDocument({ margin: 40, size: 'A4' });
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="HallTicket_${rows[0].roll_no}.pdf"`);
        doc.pipe(res);

        const s = rows[0];

        doc.fillColor('#1e3a8a').font('Helvetica-Bold').fontSize(22).text('EXAM HALL MANAGEMENT SYSTEM', { align: 'center' });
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

        doc.y = currentY + 55;
        const sigY = doc.y;
        if (s.signature_path) {
            try {
                const p = path.join(__dirname, '../public', s.signature_path);
                if (fs.existsSync(p)) doc.image(p, 40, sigY - 35, { width: 100, height: 35 });
            } catch (_) {}
        }
        doc.font('Helvetica-Bold').fontSize(10).text('Signature of Student', 40, sigY + 10);
        doc.text('(Digitally Issued)', 390, sigY - 12, { align: 'center', width: 160 });
        doc.text('Controller of Examinations', 390, sigY + 10, { align: 'center', width: 160 });

        doc.moveDown(3);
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
    });
};
