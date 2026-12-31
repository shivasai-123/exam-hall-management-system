require('dotenv').config();
const crypto = require('crypto');
const express = require('express');
const path = require('path');
const session = require('express-session');
const SQLiteStore = require('connect-sqlite3')(session);
const multer = require('multer');
const db = require('./database/db');
const controller = require('./controllers/controllers');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const isProduction = process.env.NODE_ENV === 'production';

// Validate or generate session secret
let sessionSecret = process.env.SESSION_SECRET;
if (!sessionSecret) {
    if (isProduction) {
        console.error('FATAL: SESSION_SECRET must be set in production.');
        process.exit(1);
    }
    sessionSecret = crypto.randomBytes(32).toString('hex');
    console.warn('WARNING: SESSION_SECRET not set in .env; using a temporary secret for this run.');
}

// Security headers
app.disable('x-powered-by');
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
});

// Body parsing
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// Persistent SQLite Session Store
if (isProduction) {
    app.set('trust proxy', 1);
}
const sessionStore = new SQLiteStore({
    dir: path.join(__dirname, 'database'),
    db: process.env.SESSION_DB_FILE || 'sessions.db',
    table: 'sessions',
    concurrentDB: true
});
app.locals.sessionStore = sessionStore;

app.use(session({
    name: 'ehms.sid',
    store: sessionStore,
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: {
        httpOnly: true,
        sameSite: 'lax',
        secure: isProduction && process.env.COOKIE_SECURE === 'true',
        maxAge: 1000 * 60 * 60 * 8 // 8 hours
    }
}));

// Static files & local vendor assets (offline-safe)
app.use(express.static(path.join(__dirname, 'public')));
app.get('/vendor/chart.umd.min.js', (req, res) => {
    res.sendFile(path.join(__dirname, 'node_modules', 'chart.js', 'dist', 'chart.umd.min.js'));
});
app.get('/vendor/jsQR.js', (req, res) => {
    res.sendFile(path.join(__dirname, 'node_modules', 'jsqr', 'dist', 'jsQR.js'));
});

// Health check endpoint
app.get('/api/health', (req, res) => {
    db.get('SELECT 1 AS ok', [], (err) => {
        if (err) {
            return res.status(503).json({ status: 'error', database: 'disconnected' });
        }
        res.json({
            status: 'ok',
            database: 'connected',
            uptime: Math.floor(process.uptime()),
            timestamp: new Date().toISOString()
        });
    });
});

// API Routes
const routes = require('./routes/routes');
app.use('/api', routes);

// 404 handler for unknown API routes
app.use('/api/*', (req, res) => {
    res.status(404).json({ error: `API endpoint not found: ${req.method} ${req.originalUrl}` });
});

// Default landing page
app.get('/', (req, res) => {
    res.redirect('/html/auth.html');
});

// Centralized Error Handling Middleware
app.use((err, req, res, next) => {
    if (err instanceof multer.MulterError) {
        const message = err.code === 'LIMIT_FILE_SIZE'
            ? 'File is too large. Please upload a smaller file.'
            : err.message;
        return res.status(400).json({ error: message });
    }
    if (err.type === 'entity.parse.failed') {
        return res.status(400).json({ error: 'Invalid JSON request body.' });
    }
    if (err.status && err.status >= 400 && err.status < 500) {
        return res.status(err.status).json({ error: err.message });
    }
    console.error('SERVER ERROR:', err.stack || err.message);
    res.status(500).json({
        error: 'Internal Server Error',
        details: isProduction ? undefined : err.message
    });
});

// Start server only when run directly (allows importing app in tests)
if (require.main === module) {
    controller.startReminderCron();
    const server = app.listen(PORT, () => {
        console.log(`Server running on http://localhost:${PORT}`);
    });

    const shutdown = (signal) => {
        console.log(`\nReceived ${signal}. Shutting down gracefully...`);
        server.close(() => {
            db.close((err) => {
                if (err) console.error('Error closing database:', err.message);
                process.exit(0);
            });
        });
    };

    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('unhandledRejection', (reason) => {
        console.error('UNHANDLED REJECTION:', reason);
    });
    process.on('uncaughtException', (err) => {
        console.error('UNCAUGHT EXCEPTION:', err);
        shutdown('uncaughtException');
    });
}

module.exports = app;
