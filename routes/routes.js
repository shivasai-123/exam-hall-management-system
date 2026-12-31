const express = require('express');
const router = express.Router();
const controller = require('../controllers/controllers');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

// Ensure upload directories exist (relative to project root, not cwd)
const rootDir = path.resolve(__dirname, '..');
const photosDir = path.join(rootDir, 'public', 'uploads', 'photos');
const signaturesDir = path.join(rootDir, 'public', 'uploads', 'signatures');
const tempDir = path.join(rootDir, 'public', 'uploads', 'temp');

[photosDir, signaturesDir, tempDir].forEach((dir) => {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        if (file.fieldname === 'photo') cb(null, photosDir);
        else if (file.fieldname === 'signature') cb(null, signaturesDir);
        else cb(null, tempDir);
    },
    filename: (req, file, cb) => {
        const safeExt = path.extname(file.originalname).toLowerCase();
        const owner = req.session && req.session.userId ? req.session.userId : 'guest';
        const random = Math.floor(Math.random() * 10000);
        cb(null, `${owner}_${Date.now()}_${random}${safeExt}`);
    }
});

// Strict upload filter for student images (photo / signature)
const imageUpload = multer({
    storage,
    limits: { fileSize: 2 * 1024 * 1024 }, // 2 MB
    fileFilter: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        const allowedExt = /^\.(jpe?g|png)$/.test(ext);
        const allowedMime = ['image/jpeg', 'image/jpg', 'image/png'].includes(file.mimetype);
        if (allowedExt && allowedMime) return cb(null, true);
        const err = new Error('Only JPG, JPEG, and PNG image files are allowed.');
        err.status = 400;
        cb(err);
    }
});

// Strict upload filter for Excel / CSV bulk import
const sheetUpload = multer({
    storage,
    limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB
    fileFilter: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        const allowedExt = /^\.(xlsx|xls|csv)$/.test(ext);
        if (allowedExt) return cb(null, true);
        const err = new Error('Only XLSX, XLS, and CSV files are allowed.');
        err.status = 400;
        cb(err);
    }
});

// Role-based access control middleware
const checkAuth = (req, res, next) => {
    if (req.session && req.session.userId) return next();
    res.status(401).json({ error: 'Unauthorized. Please login.' });
};

const checkAdmin = (req, res, next) => {
    if (!req.session || !req.session.userId) {
        return res.status(401).json({ error: 'Unauthorized. Please login.' });
    }
    if (req.session.role === 'admin') return next();
    res.status(403).json({ error: 'Access denied. Admins only.' });
};

const checkStudent = (req, res, next) => {
    if (!req.session || !req.session.userId) {
        return res.status(401).json({ error: 'Unauthorized. Please login.' });
    }
    if (req.session.role === 'student') return next();
    res.status(403).json({ error: 'Access denied. Students only.' });
};

const checkAdminOrInvig = (req, res, next) => {
    if (!req.session || !req.session.userId) {
        return res.status(401).json({ error: 'Unauthorized. Please login.' });
    }
    if (req.session.role === 'admin' || req.session.role === 'invigilator') return next();
    res.status(403).json({ error: 'Access denied. Staff only.' });
};

// --- AUTH ROUTES ---
router.post('/auth/login', controller.login);
router.post('/auth/register', controller.register);
router.get('/auth/logout', controller.logout);
router.post('/auth/logout', controller.logout);
router.get('/auth/session', controller.checkSession);
router.post('/auth/change-password', checkAuth, controller.changePassword);

// --- DASHBOARD STATS ---
router.get('/stats', checkAdmin, controller.getStats);

// --- EXAM MANAGEMENT ---
router.get('/exams', checkAuth, controller.getExams);
router.get('/exams/:id/readiness', checkAdmin, controller.getExamReadiness);
router.post('/exams', checkAdmin, controller.addExam);
router.put('/exams/:id', checkAdmin, controller.updateExam);
router.delete('/exams/:id', checkAdmin, controller.deleteExam);

// --- HALL MANAGEMENT ---
router.get('/halls', checkAuth, controller.getHalls);
router.post('/halls', checkAdmin, controller.addHall);
router.put('/halls/:id', checkAdmin, controller.updateHall);
router.delete('/halls/:id', checkAdmin, controller.deleteHall);

// --- STUDENT MANAGEMENT ---
router.get('/students', checkAdmin, controller.getStudents);
router.post('/students', checkAdmin, controller.addStudent);
router.put('/students/:id', checkAdmin, controller.updateStudent);
router.delete('/students/:id', checkAdmin, controller.deleteStudent);

// --- MEDIA & BULK IMPORT ---
router.post('/students/upload-photo', checkStudent, imageUpload.single('photo'), controller.uploadPhoto);
router.post('/students/upload-signature', checkStudent, imageUpload.single('signature'), controller.uploadSignature);
router.post('/students/bulk-import', checkAdmin, sheetUpload.single('excel'), controller.bulkImportStudents);

// --- INVIGILATOR MANAGEMENT ---
router.get('/invigilators', checkAdmin, controller.getInvigilators);
router.post('/invigilators', checkAdmin, controller.addInvigilator);
router.put('/invigilators/:id', checkAdmin, controller.updateInvigilator);
router.delete('/invigilators/:id', checkAdmin, controller.deleteInvigilator);

// --- ASSIGNMENTS ---
router.get('/assignments', checkAdminOrInvig, controller.getAssignments);

// --- SEATING, ATTENDANCE & EXPORTS ---
router.post('/generate-seating', checkAdmin, controller.generateSeating);
router.get('/seating/grid', checkAdminOrInvig, controller.getSeatingGrid);
router.get('/seating', checkAuth, controller.getSeating);
router.delete('/seating/:examId', checkAdmin, controller.clearSeating);
router.post('/update-attendance', checkAdminOrInvig, controller.updateAttendance);
router.get('/export-seating', checkAdminOrInvig, controller.exportSeatingPDF);
router.get('/export-seating-csv', checkAdminOrInvig, controller.exportSeatingCSV);
router.get('/export-hall-ticket', checkAuth, controller.exportHallTicketPDF);

// --- RESULTS ---
router.get('/results', checkAuth, controller.getResults);
router.post('/results', checkAdmin, controller.addResult);
router.delete('/results/:id', checkAdmin, controller.deleteResult);

// --- HELP DESK QUERIES ---
router.get('/queries', checkAuth, controller.getQueries);
router.post('/queries', checkStudent, controller.addQuery);
router.post('/queries/:id/resolve', checkAdmin, controller.resolveQuery);
router.delete('/queries/:id', checkAdmin, controller.deleteQuery);

module.exports = router;
