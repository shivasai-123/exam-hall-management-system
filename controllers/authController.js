const db = require('../database/db');
const bcrypt = require('bcrypt');

// Unified Login
exports.login = (req, res) => {
    const { username, password, role } = req.body;

    if (!username || !password || !role) {
        return res.status(400).json({ error: 'All fields are required.' });
    }

    let query, params;

    if (role === 'student') {
        // Students login with email OR roll_no (User request said "Email / Username", for student Roll No is often Username)
        // Let's support both Roll No or Email for students
        query = "SELECT * FROM students WHERE email = ? OR roll_no = ?";
        params = [username, username];
    } else if (role === 'admin' || role === 'invigilator') {
        // Admins/Invigilators login with username or email
        query = "SELECT * FROM users WHERE (username = ? OR email = ?) AND role = ?";
        params = [username, username, role];
    } else {
        return res.status(400).json({ error: 'Invalid role.' });
    }

    db.get(query, params, (err, user) => {
        if (err) return res.status(500).json({ error: err.message });
        if (!user) return res.status(401).json({ error: 'Invalid credentials or role.' });

        bcrypt.compare(password, user.password, (err, match) => {
            if (match) {
                req.session.userId = user.id;
                req.session.role = role;
                req.session.username = user.name;
                req.session.identity = (role === 'student') ? user.roll_no : user.username;

                // Redirects based on role
                let redirectUrl = '/html/admin-dashboard.html';
                if (role === 'student') redirectUrl = '/html/student-dashboard.html';
                if (role === 'invigilator') redirectUrl = '/html/invigilator-dashboard.html';

                return res.json({ message: 'Login successful', redirect: redirectUrl, role: role });
            } else {
                return res.status(401).json({ error: 'Invalid credentials.' });
            }
        });
    });
};

// Unified Registration
exports.register = (req, res) => {
    const data = req.body;
    const { role, name, email, password, confirm_password } = data;

    // Basic Validation
    if (!name || !email || !password || !role) {
        return res.status(400).json({ error: 'Missing required fields.' });
    }
    if (password !== confirm_password) {
        return res.status(400).json({ error: 'Passwords do not match.' });
    }

    const saltRounds = 10;
    bcrypt.hash(password, saltRounds, (err, hash) => {
        if (err) return res.status(500).json({ error: "Encryption error" });

        if (role === 'student') {
            // Student Fields: Roll No, Dept, Year/Sem
            const { roll_no, department, year_semester } = data;
            if (!roll_no || !department) return res.status(400).json({ error: 'Roll No and Department required for students.' });

            db.run(
                "INSERT INTO students (roll_no, name, email, department, year_semester, password) VALUES (?, ?, ?, ?, ?, ?)",
                [roll_no, name, email, department, year_semester, hash],
                function (err) {
                    if (err) {
                        return res.status(500).json({ error: err.message.includes('UNIQUE') ? 'Roll No or Email already exists.' : err.message });
                    }
                    res.json({ message: 'Student registration successful! Please login.' });
                }
            );

        } else if (role === 'invigilator') {
            // Invigilator Fields: Employee ID, Dept, Phone
            const { employee_id, department, phone } = data;
            // Use Employee ID as username if not provided separately? User/Pass login usually needs username.
            // Let's assume Employee ID IS the username for Login.
            const username = employee_id;

            if (!employee_id) return res.status(400).json({ error: 'Employee ID required.' });

            db.run(
                "INSERT INTO users (username, password, role, name, department, contact, email, employee_id, phone) VALUES (?, ?, 'invigilator', ?, ?, ?, ?, ?, ?)",
                [username, hash, name, department, phone, email, employee_id, phone], // Map phone to contact too
                function (err) {
                    if (err) return res.status(500).json({ error: err.message.includes('UNIQUE') ? 'Employee ID/Username already exists.' : err.message });
                    res.json({ message: 'Invigilator registration successful! Please login.' });
                }
            );

        } else if (role === 'admin') {
            // Admin Fields: Admin ID, Designation
            const { admin_id, designation } = data;
            const username = admin_id; // Use Admin ID as username

            if (!admin_id) return res.status(400).json({ error: 'Admin ID required.' });

            db.run(
                "INSERT INTO users (username, password, role, name, email, admin_id, designation) VALUES (?, ?, 'admin', ?, ?, ?, ?)",
                [username, hash, name, email, admin_id, designation],
                function (err) {
                    if (err) return res.status(500).json({ error: err.message.includes('UNIQUE') ? 'Admin ID/Username already exists.' : err.message });
                    res.json({ message: 'Admin registration successful! Please login.' });
                }
            );
        } else {
            res.status(400).json({ error: 'Invalid role specified.' });
        }
    });
};

exports.logout = (req, res) => {
    req.session.destroy();
    res.json({ message: 'Logged out', redirect: '/html/login.html' });
};

exports.checkSession = (req, res) => {
    if (req.session.userId) {
        res.json({
            loggedIn: true,
            role: req.session.role,
            username: req.session.username,
            id: req.session.userId
        });
    } else {
        res.json({ loggedIn: false });
    }
};
