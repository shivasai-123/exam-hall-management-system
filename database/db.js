const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const bcrypt = require('bcrypt');

const dbPath = path.resolve(__dirname, 'exam_hall.db');

const db = new sqlite3.Database(dbPath, (err) => {
    if (err) {
        console.error('Error opening database ' + dbPath + ': ' + err.message);
    } else {
        console.log('Connected to the SQLite database.');
        // Enforce foreign key constraints on every connection
        db.run('PRAGMA foreign_keys = ON');
        initDb();
    }
});

// Promise helpers for cleaner async/await flows while preserving callback compatibility
db.getAsync = (sql, params = []) => new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row)));
});

db.allAsync = (sql, params = []) => new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
});

db.runAsync = (sql, params = []) => new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
        if (err) reject(err);
        else resolve({ lastID: this.lastID, changes: this.changes });
    });
});

function initDb() {
    db.serialize(() => {
        // Users Table (Admin & Invigilators)
        db.run(`CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT UNIQUE NOT NULL,
            password TEXT NOT NULL,
            role TEXT NOT NULL CHECK(role IN ('admin', 'invigilator')),
            name TEXT,
            department TEXT,
            contact TEXT,
            email TEXT,
            employee_id TEXT,
            admin_id TEXT,
            designation TEXT,
            phone TEXT
        )`);

        // Students Table
        db.run(`CREATE TABLE IF NOT EXISTS students (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            roll_no TEXT UNIQUE NOT NULL,
            name TEXT NOT NULL,
            father_name TEXT,
            department TEXT NOT NULL,
            section TEXT,
            password TEXT NOT NULL,
            email TEXT,
            year_semester TEXT,
            photo_path TEXT,
            signature_path TEXT
        )`);

        // Exams Table (Phase 1: target eligibility + seating mode metadata)
        db.run(`CREATE TABLE IF NOT EXISTS exams (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            subject_code TEXT,
            subject_name TEXT NOT NULL,
            exam_date TEXT NOT NULL,
            start_time TEXT NOT NULL,
            end_time TEXT NOT NULL,
            target_departments TEXT DEFAULT '',
            target_year TEXT DEFAULT '',
            target_section TEXT DEFAULT '',
            seating_mode TEXT DEFAULT 'alternate_branch'
        )`);

        // Halls Table (Phase 1: optional 2D grid rows & cols)
        db.run(`CREATE TABLE IF NOT EXISTS halls (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            hall_name TEXT UNIQUE NOT NULL,
            capacity INTEGER NOT NULL,
            location TEXT,
            rows INTEGER,
            cols INTEGER
        )`);

        // Seating Arrangement Table (Phase 1: 2D seat_row & seat_col)
        db.run(`CREATE TABLE IF NOT EXISTS seating (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            exam_id INTEGER NOT NULL,
            student_id INTEGER NOT NULL,
            hall_id INTEGER NOT NULL,
            seat_number TEXT NOT NULL,
            seat_row INTEGER,
            seat_col INTEGER,
            attendance TEXT DEFAULT 'Not Marked',
            FOREIGN KEY (exam_id) REFERENCES exams(id) ON DELETE CASCADE,
            FOREIGN KEY (student_id) REFERENCES students(id) ON DELETE CASCADE,
            FOREIGN KEY (hall_id) REFERENCES halls(id) ON DELETE CASCADE,
            UNIQUE(exam_id, student_id)
        )`);

        // Invigilator Assignments Table
        db.run(`CREATE TABLE IF NOT EXISTS assignments (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            exam_id INTEGER NOT NULL,
            hall_id INTEGER NOT NULL,
            invigilator_id INTEGER NOT NULL,
            checkin_status TEXT NOT NULL DEFAULT 'Pending',
            checked_in_at DATETIME,
            checkin_note TEXT DEFAULT '',
            FOREIGN KEY (exam_id) REFERENCES exams(id) ON DELETE CASCADE,
            FOREIGN KEY (hall_id) REFERENCES halls(id) ON DELETE CASCADE,
            FOREIGN KEY (invigilator_id) REFERENCES users(id) ON DELETE CASCADE,
            UNIQUE(exam_id, hall_id)
        )`);

        // Results Table
        db.run(`CREATE TABLE IF NOT EXISTS results (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            student_id INTEGER NOT NULL,
            exam_id INTEGER NOT NULL,
            marks INTEGER,
            grade TEXT,
            remarks TEXT,
            FOREIGN KEY (student_id) REFERENCES students(id) ON DELETE CASCADE,
            FOREIGN KEY (exam_id) REFERENCES exams(id) ON DELETE CASCADE,
            UNIQUE(student_id, exam_id)
        )`);

        // Help Desk Queries Table
        db.run(`CREATE TABLE IF NOT EXISTS queries (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            student_id INTEGER NOT NULL,
            subject TEXT NOT NULL,
            message TEXT NOT NULL,
            status TEXT DEFAULT 'Pending',
            response TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (student_id) REFERENCES students(id) ON DELETE CASCADE
        )`);

        // Notice Board / Announcements Table (Phase 2)
        db.run(`CREATE TABLE IF NOT EXISTS notices (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            title TEXT NOT NULL,
            message TEXT NOT NULL,
            audience TEXT NOT NULL DEFAULT 'ALL' CHECK(audience IN ('ALL', 'student', 'invigilator')),
            priority TEXT NOT NULL DEFAULT 'Normal' CHECK(priority IN ('Normal', 'Important', 'Urgent')),
            created_by INTEGER,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
        )`);

        // Invigilator Duty Swap Requests Table (Phase 2)
        db.run(`CREATE TABLE IF NOT EXISTS duty_swaps (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            assignment_id INTEGER NOT NULL,
            requester_id INTEGER NOT NULL,
            suggested_invigilator_id INTEGER,
            assigned_invigilator_id INTEGER,
            reason TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending', 'Approved', 'Rejected')),
            admin_note TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            resolved_at DATETIME,
            FOREIGN KEY (assignment_id) REFERENCES assignments(id) ON DELETE CASCADE,
            FOREIGN KEY (requester_id) REFERENCES users(id) ON DELETE CASCADE,
            FOREIGN KEY (suggested_invigilator_id) REFERENCES users(id) ON DELETE SET NULL,
            FOREIGN KEY (assigned_invigilator_id) REFERENCES users(id) ON DELETE SET NULL
        )`);

        // Password Reset OTPs Table (Phase 4)
        db.run(`CREATE TABLE IF NOT EXISTS password_resets (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            role TEXT NOT NULL CHECK(role IN ('admin', 'invigilator', 'student')),
            account_id INTEGER NOT NULL,
            email TEXT NOT NULL,
            otp_hash TEXT NOT NULL,
            expires_at INTEGER NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0,
            max_attempts INTEGER NOT NULL DEFAULT 5,
            used INTEGER NOT NULL DEFAULT 0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )`);

        // Audit Logs Table (Phase 4 - append-only via app API)
        db.run(`CREATE TABLE IF NOT EXISTS audit_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER,
            user_identifier TEXT,
            role TEXT,
            action TEXT NOT NULL,
            description TEXT NOT NULL,
            ip_address TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )`);

        // Per-User UI Preferences & Settings Table
        db.run(`CREATE TABLE IF NOT EXISTS user_preferences (
            role TEXT NOT NULL CHECK(role IN ('admin', 'invigilator', 'student')),
            account_id INTEGER NOT NULL,
            preferences_json TEXT NOT NULL DEFAULT '{}',
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (role, account_id)
        )`);

        // Backward-compatible migrations for older database files
        const columnsToAdd = [
            { table: 'users', col: 'email TEXT' },
            { table: 'users', col: 'employee_id TEXT' },
            { table: 'users', col: 'admin_id TEXT' },
            { table: 'users', col: 'designation TEXT' },
            { table: 'users', col: 'phone TEXT' },
            { table: 'students', col: 'father_name TEXT' },
            { table: 'students', col: 'year_semester TEXT' },
            { table: 'students', col: 'photo_path TEXT' },
            { table: 'students', col: 'signature_path TEXT' },
            { table: 'students', col: 'section TEXT' },
            { table: 'exams', col: "target_departments TEXT DEFAULT ''" },
            { table: 'exams', col: "target_year TEXT DEFAULT ''" },
            { table: 'exams', col: "target_section TEXT DEFAULT ''" },
            { table: 'exams', col: "seating_mode TEXT DEFAULT 'alternate_branch'" },
            { table: 'halls', col: 'rows INTEGER' },
            { table: 'halls', col: 'cols INTEGER' },
            { table: 'seating', col: "attendance TEXT DEFAULT 'Not Marked'" },
            { table: 'seating', col: 'seat_row INTEGER' },
            { table: 'seating', col: 'seat_col INTEGER' },
            { table: 'assignments', col: "checkin_status TEXT DEFAULT 'Pending'" },
            { table: 'assignments', col: 'checked_in_at DATETIME' },
            { table: 'assignments', col: "checkin_note TEXT DEFAULT ''" }
        ];

        columnsToAdd.forEach((item) => {
            db.run(`ALTER TABLE ${item.table} ADD COLUMN ${item.col}`, () => {
                // Ignore "duplicate column name" errors
            });
        });

        // Useful indexes for faster lookups
        db.run('CREATE INDEX IF NOT EXISTS idx_seating_exam ON seating(exam_id)');
        db.run('CREATE INDEX IF NOT EXISTS idx_seating_student ON seating(student_id)');
        db.run('CREATE INDEX IF NOT EXISTS idx_seating_hall ON seating(hall_id)');
        db.run('CREATE INDEX IF NOT EXISTS idx_assignments_exam ON assignments(exam_id)');
        db.run('CREATE INDEX IF NOT EXISTS idx_results_student ON results(student_id)');
        db.run('CREATE INDEX IF NOT EXISTS idx_queries_student ON queries(student_id)');
        db.run('CREATE INDEX IF NOT EXISTS idx_exams_date ON exams(exam_date)');
        db.run('CREATE INDEX IF NOT EXISTS idx_notices_audience ON notices(audience)');
        db.run('CREATE INDEX IF NOT EXISTS idx_duty_swaps_status ON duty_swaps(status)');
        db.run('CREATE INDEX IF NOT EXISTS idx_duty_swaps_requester ON duty_swaps(requester_id)');
        db.run('CREATE INDEX IF NOT EXISTS idx_password_resets_lookup ON password_resets(email, role, used)');
        db.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC)');
        db.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs(action)');
        db.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_role ON audit_logs(role)');

        // Seed default admin if none exists
        const adminUsername = process.env.DEFAULT_ADMIN_USERNAME || 'admin';
        const adminPassword = process.env.DEFAULT_ADMIN_PASSWORD || 'admin';
        const saltRounds = 10;

        db.get("SELECT id FROM users WHERE role = 'admin'", (err, row) => {
            if (err) {
                console.error('Error checking admin user:', err.message);
                return;
            }
            if (!row) {
                bcrypt.hash(adminPassword, saltRounds, (hashErr, hash) => {
                    if (hashErr) {
                        console.error('Error hashing default admin password:', hashErr);
                        return;
                    }
                    db.run(
                        'INSERT INTO users (username, password, role, name, admin_id, designation) VALUES (?, ?, ?, ?, ?, ?)',
                        [adminUsername, hash, 'admin', 'Administrator', 'ADM001', 'System Admin'],
                        (insertErr) => {
                            if (insertErr) console.error('Error creating default admin:', insertErr.message);
                            else {
                                console.log(`Default admin created (username: ${adminUsername}).`);
                                if (!process.env.DEFAULT_ADMIN_PASSWORD) {
                                    console.warn('SECURITY WARNING: Default admin password is "admin". Change it after logging in!');
                                }
                            }
                        }
                    );
                });
            }
        });
    });
}

module.exports = db;
