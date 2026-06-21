const express = require('express');
const router = express.Router();
const authController = require('../controllers/authController');

// Unified Auth
router.post('/login', authController.login);
router.post('/register', authController.register);

// Session/Logout
router.get('/logout', authController.logout);
router.get('/session', authController.checkSession);

// Backward compatibility (optional, but good if old pages are still hit)
router.post('/login-admin', (req, res) => { req.body.role = 'admin'; authController.login(req, res); });
router.post('/login-student', (req, res) => { req.body.role = 'student'; authController.login(req, res); });
router.post('/login-invigilator', (req, res) => { req.body.role = 'invigilator'; authController.login(req, res); });

module.exports = router;
