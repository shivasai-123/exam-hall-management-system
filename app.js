// --- GLOBAL SAFETY SHIELDS (PREVENT CRASHING) ---
process.on('uncaughtException', (err) => {
    console.error('CRITICAL ERROR CAUGHT:', err.message);
    // Server stays alive!
});

process.on('unhandledRejection', (reason, promise) => {
    console.error('UNHANDLED REJECTION:', reason);
    // Server stays alive!
});

require('dotenv').config(); // Load environment variables from .env file
const express = require('express');
const path = require('path');
const session = require('express-session');
const bodyParser = require('body-parser');
const db = require('./database/db');

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));

// Session Setup
app.use(session({
    secret: process.env.SESSION_SECRET || 'ehms-default-secret-key', // Use env variable
    resave: false,
    saveUninitialized: true,
    cookie: { secure: false } // Set to true if using HTTPS
}));

// Static Files
app.use(express.static(path.join(__dirname, 'public')));

// Routes
// Consolidated Routes
const routes = require('./routes/routes');
app.use('/api', routes);

app.get('/', (req, res) => {
    res.redirect('/html/auth.html');
});

// Final Error Handling Middleware (Keep Server Alive)
app.use((err, req, res, next) => {
    console.error('SERVER ERROR:', err.stack);
    res.status(500).json({ error: 'Internal Server Error', details: err.message });
});

// Start Server
app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
});
