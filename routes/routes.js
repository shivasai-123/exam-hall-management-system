const express = require('express');
const router = express.Router();
const controller = require('../controllers/controllers');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

// Create upload directories if they don't exist
const uploadDirs = ['./public/uploads/photos', './public/uploads/signatures', './public/uploads/temp'];
uploadDirs.forEach(dir => {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        if (file.fieldname === 'photo') cb(null, './public/uploads/photos');
        else if (file.fieldname === 'signature') cb(null, './public/uploads/signatures');
        else cb(null, './public/uploads/temp');
    },
    filename: (req, file, cb) => {
        cb(null, `${req.session.userId || 'guest'}_${Date.now()}${path.extname(file.originalname)}`);
    }
});

const upload = multer({ 
    storage,
    limits: { fileSize: 2 * 1024 * 1024 }, // 2MB limit
    fileFilter: (req, file, cb) => {
        const allowedTypes = /jpeg|jpg|png|xlsx|xls|csv/;
        const extname = allowedTypes.test(path.extname(file.originalname).toLowerCase());
        if (extname) return cb(null, true);
        cb(new Error('Invalid file type'));
    }
});

// Middleware
const checkAuth = (req, res, next) => {
    if (req.session.userId) next();
    else res.status(401).json({ error: 'Unauthorized. Please login.' });
};

const checkAdmin = (req, res, next) => {
    if (req.session.role === 'admin') next();
    else res.status(403).json({ error: 'Access denied. Admins only.' });
};

const checkAdminOrInvig = (req, res, next) => {
    if (req.session.role === 'admin' || req.session.role === 'invigilator') next();
    else res.status(403).json({ error: 'Access denied.' });
};

// --- AUTH ROUTES ---
router.post('/auth/login', controller.login);
router.post('/auth/register', controller.register);
router.get('/auth/logout', controller.logout);
router.get('/auth/session', controller.checkSession);

// --- MANAGEMENT ROUTES ---
router.get('/exams', controller.getExams);
router.post('/exams', checkAdmin, controller.addExam);
router.delete('/exams/:id', checkAdmin, controller.deleteExam);

router.get('/halls', controller.getHalls);
router.post('/halls', checkAdmin, controller.addHall);
router.delete('/halls/:id', checkAdmin, controller.deleteHall);

router.get('/students', checkAdmin, controller.getStudents);
router.post('/students', checkAdmin, controller.addStudent);
router.delete('/students/:id', checkAdmin, controller.deleteStudent);

// --- MEDIA & BULK ROUTES ---
router.post('/students/upload-photo', checkAuth, upload.single('photo'), controller.uploadPhoto);
router.post('/students/upload-signature', checkAuth, upload.single('signature'), controller.uploadSignature);
router.post('/students/bulk-import', checkAdmin, upload.single('excel'), controller.bulkImportStudents);

router.get('/invigilators', checkAdmin, controller.getInvigilators);
router.post('/invigilators', checkAdmin, controller.addInvigilator);
router.delete('/invigilators/:id', checkAdmin, controller.deleteInvigilator);

// --- SEATING & ATTENDANCE ROUTES ---
router.post('/generate-seating', checkAdmin, controller.generateSeating);
router.get('/seating', checkAuth, controller.getSeating);
router.post('/update-attendance', checkAdminOrInvig, controller.updateAttendance);
router.get('/export-seating', checkAuth, controller.exportSeatingPDF);
router.get('/export-hall-ticket', checkAuth, controller.exportHallTicketPDF);

// --- RESULT ROUTES ---
router.get('/results', checkAuth, controller.getResults);
router.post('/results', checkAdmin, controller.addResult);

// --- HELP DESK ROUTES ---
router.get('/queries', checkAuth, controller.getQueries);
router.post('/queries', checkAuth, controller.addQuery);
router.post('/queries/:id/resolve', checkAdmin, controller.resolveQuery);

// --- DEBUG ROUTES ---
router.get('/debug/students', checkAdmin, (req, res) => {
    const db = require('../database/db');
    db.all("SELECT id, roll_no, name, department FROM students LIMIT 20", [], (err, rows) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json(rows);
    });
});

module.exports = router;
