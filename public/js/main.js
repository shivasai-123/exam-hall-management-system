// Warn if opened directly via file:// protocol
if (window.location.protocol === 'file:') {
    alert('You are opening this file directly. Please start the server and visit http://localhost:3000 instead.');
}

// --- THEME & PER-USER PREFERENCES ENGINE ---
const THEME_KEY = 'ehms-theme';
const DEFAULT_USER_PREFERENCES = {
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
};

const ACCENT_PALETTE_MAP = {
    emerald: { light: '#047857', secondary: '#10b981' },
    teal: { light: '#0f766e', secondary: '#14b8a6' },
    violet: { light: '#6d28d9', secondary: '#8b5cf6' },
    crimson: { light: '#be123c', secondary: '#f43f5e' },
    amber: { light: '#b45309', secondary: '#f59e0b' },
    terracotta: { light: '#c2410c', secondary: '#f97316' }
};

window._ehmsActiveUser = null;
window._ehmsActivePrefs = { ...DEFAULT_USER_PREFERENCES };

function getUserPrefStorageKey(user) {
    if (!user || !user.role || !user.id) return null;
    return `ehms-prefs-${user.role}:${user.id}`;
}

function resolveThemeMode(mode) {
    if (mode === 'system') {
        const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
        return prefersDark ? 'dark' : 'light';
    }
    return mode === 'dark' ? 'dark' : 'light';
}

function getPreferredTheme() {
    try {
        const saved = localStorage.getItem(THEME_KEY);
        if (saved === 'dark' || saved === 'light' || saved === 'system') {
            return resolveThemeMode(saved);
        }
    } catch (_) {}
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function isDarkMode() {
    return document.documentElement.getAttribute('data-theme') === 'dark';
}

function updateThemeToggleButtons() {
    const dark = isDarkMode();
    document.querySelectorAll('[data-theme-toggle]').forEach((btn) => {
        btn.textContent = dark ? '☀️ Light' : '🌙 Dark';
        btn.setAttribute('aria-label', dark ? 'Switch to light mode' : 'Switch to dark mode');
    });
}

function applyTheme(theme, persistLocal = true) {
    const resolved = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', resolved);
    if (persistLocal) {
        try {
            localStorage.setItem(THEME_KEY, resolved);
        } catch (_) {}
    }
    updateThemeToggleButtons();
    window.dispatchEvent(new CustomEvent('ehms-theme-change', { detail: { theme: resolved } }));
}

function applyUserPreferences(prefs) {
    const merged = { ...DEFAULT_USER_PREFERENCES, ...(prefs || {}) };
    if (!ACCENT_PALETTE_MAP[merged.accent_color]) {
        merged.accent_color = 'emerald';
    }
    window._ehmsActivePrefs = merged;
    const root = document.documentElement;
    root.setAttribute('data-accent', merged.accent_color || 'emerald');
    root.setAttribute('data-density', merged.ui_density || 'comfortable');
    root.setAttribute('data-font-scale', merged.font_scale || 'medium');
    root.setAttribute('data-reduced-motion', merged.reduced_motion ? 'true' : 'false');

    const resolvedTheme = resolveThemeMode(merged.theme_mode || 'light');
    applyTheme(resolvedTheme, true);

    if (window._ehmsActiveUser) {
        const key = getUserPrefStorageKey(window._ehmsActiveUser);
        if (key) {
            try { localStorage.setItem(key, JSON.stringify(merged)); } catch (_) {}
        }
    }
    window.dispatchEvent(new CustomEvent('ehms-preferences-change', { detail: { preferences: merged } }));
    return merged;
}

async function loadUserPreferences(user) {
    window._ehmsActiveUser = user || null;
    const key = getUserPrefStorageKey(user);
    if (key) {
        try {
            const cached = JSON.parse(localStorage.getItem(key) || 'null');
            if (cached) applyUserPreferences(cached);
        } catch (_) {}
    }

    const res = await apiCall('/api/preferences');
    if (res && res.preferences) {
        return applyUserPreferences(res.preferences);
    }
    return applyUserPreferences(window._ehmsActivePrefs);
}

async function saveUserPreferences(patch, syncServer = true) {
    const updated = { ...window._ehmsActivePrefs, ...(patch || {}) };
    applyUserPreferences(updated);
    if (!syncServer || !window._ehmsActiveUser) return { preferences: updated };

    const res = await apiCall('/api/preferences', 'PUT', updated);
    if (res && res.preferences) {
        applyUserPreferences(res.preferences);
    }
    return res;
}

async function resetUserPreferences() {
    const res = await apiCall('/api/preferences', 'DELETE');
    const resetPrefs = (res && res.preferences) ? res.preferences : { ...DEFAULT_USER_PREFERENCES };
    const key = getUserPrefStorageKey(window._ehmsActiveUser);
    if (key) {
        try { localStorage.removeItem(key); } catch (_) {}
    }
    applyUserPreferences(resetPrefs);
    return res;
}

function getActiveAccentColor() {
    const key = (window._ehmsActivePrefs && window._ehmsActivePrefs.accent_color) || 'emerald';
    const pair = ACCENT_PALETTE_MAP[key] || ACCENT_PALETTE_MAP.emerald;
    return isDarkMode() ? pair.secondary : pair.light;
}

function toggleTheme() {
    const next = isDarkMode() ? 'light' : 'dark';
    if (window._ehmsActiveUser) {
        window._ehmsActivePrefs = { ...window._ehmsActivePrefs, theme_mode: next };
        const key = getUserPrefStorageKey(window._ehmsActiveUser);
        if (key) {
            try { localStorage.setItem(key, JSON.stringify(window._ehmsActivePrefs)); } catch (_) {}
        }
        apiCall('/api/preferences', 'PUT', { theme_mode: next }).catch(() => {});
    }
    applyTheme(next);
}

if (window.matchMedia) {
    try {
        const mq = window.matchMedia('(prefers-color-scheme: dark)');
        const onSystemThemeChange = () => {
            if (window._ehmsActivePrefs && window._ehmsActivePrefs.theme_mode === 'system') {
                applyUserPreferences(window._ehmsActivePrefs);
            }
        };
        if (mq.addEventListener) mq.addEventListener('change', onSystemThemeChange);
    } catch (_) {}
}

// Apply saved theme immediately to avoid flash on load
applyTheme(getPreferredTheme());
document.addEventListener('DOMContentLoaded', updateThemeToggleButtons);

// Safely escape user-controlled text before injecting into HTML
function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// Reusable Pagination Bar
window._ehmsPaginationHandlers = {};

function renderPagination(containerId, pagination, onPageChange) {
    const container = document.getElementById(containerId);
    if (!container) return;
    if (!pagination || pagination.total === 0) {
        container.innerHTML = '';
        return;
    }

    window._ehmsPaginationHandlers[containerId] = onPageChange;
    const { page, limit, total, totalPages } = pagination;
    const start = (page - 1) * limit + 1;
    const end = Math.min(total, page * limit);

    const pages = [];
    const minP = Math.max(1, page - 2);
    const maxP = Math.min(totalPages, page + 2);
    if (minP > 1) pages.push(1);
    if (minP > 2) pages.push('...');
    for (let p = minP; p <= maxP; p++) pages.push(p);
    if (maxP < totalPages - 1) pages.push('...');
    if (maxP < totalPages) pages.push(totalPages);

    const safeId = escapeHtml(containerId);
    container.innerHTML = `
        <div class="pagination-bar">
            <div class="pagination-info">Showing <strong>${start}–${end}</strong> of <strong>${total}</strong> record(s)</div>
            <div class="pagination-controls">
                <label style="font-size:0.8rem;display:flex;align-items:center;gap:0.35rem;">
                    Rows:
                    <select class="page-size-select" onchange="window._ehmsPaginationHandlers['${safeId}'](1, Number(this.value))">
                        ${[10, 20, 50].map((sz) => `<option value="${sz}" ${sz === limit ? 'selected' : ''}>${sz}</option>`).join('')}
                    </select>
                </label>
                <div class="pagination-pages">
                    <button type="button" class="page-btn" ${page <= 1 ? 'disabled' : ''} onclick="window._ehmsPaginationHandlers['${safeId}'](${page - 1}, ${limit})">&laquo; Prev</button>
                    ${pages.map((p) => p === '...'
                        ? '<span class="page-ellipsis">…</span>'
                        : `<button type="button" class="page-btn ${p === page ? 'active' : ''}" onclick="window._ehmsPaginationHandlers['${safeId}'](${p}, ${limit})">${p}</button>`).join('')}
                    <button type="button" class="page-btn" ${page >= totalPages ? 'disabled' : ''} onclick="window._ehmsPaginationHandlers['${safeId}'](${page + 1}, ${limit})">Next &raquo;</button>
                </div>
            </div>
        </div>
    `;
}

// Non-blocking toast notifications
function ensureToastContainer() {
    let container = document.getElementById('toast-container');
    if (!container) {
        container = document.createElement('div');
        container.id = 'toast-container';
        container.className = 'toast-container';
        document.body.appendChild(container);
    }
    return container;
}

function showToast(message, type = 'info', duration = 3500) {
    const container = ensureToastContainer();
    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.textContent = message;
    container.appendChild(toast);

    requestAnimationFrame(() => toast.classList.add('show'));
    setTimeout(() => {
        toast.classList.remove('show');
        setTimeout(() => toast.remove(), 250);
    }, duration);
}

// Centralized API helper
async function apiCall(url, method = 'GET', body = null) {
    const options = {
        method,
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin'
    };
    if (body !== null && body !== undefined) {
        options.body = JSON.stringify(body);
    }

    try {
        const response = await fetch(url, options);
        const contentType = response.headers.get('content-type') || '';
        const payload = contentType.includes('application/json')
            ? await response.json()
            : { message: await response.text() };

        if (!response.ok) {
            return {
                ...payload,
                error: payload.error || `Request failed (${response.status})`,
                _status: response.status
            };
        }
        return payload;
    } catch (error) {
        console.error('API Error:', error);
        return { error: 'Network error occurred. Please check if the server is running.' };
    }
}

// Handle login forms
function handleLogin(formId, apiEndpoint, alertElId = null) {
    const form = document.getElementById(formId);
    if (!form) return;

    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const formData = new FormData(form);
        const data = Object.fromEntries(formData.entries());
        const button = form.querySelector('button[type="submit"]');
        const originalText = button.innerText;
        const alertEl = alertElId ? document.getElementById(alertElId) : null;

        if (alertEl) {
            alertEl.style.display = 'none';
            alertEl.textContent = '';
        }

        button.disabled = true;
        button.innerText = 'Signing in...';

        const result = await apiCall(apiEndpoint, 'POST', data);

        if (result.redirect) {
            window.location.href = result.redirect;
        } else {
            const msg = result.error || 'Login failed.';
            if (alertEl) {
                alertEl.className = 'alert alert-error';
                alertEl.textContent = msg;
                alertEl.style.display = 'block';
            } else {
                showToast(msg, 'error');
            }
            button.disabled = false;
            button.innerText = originalText;
        }
    });
}

// Check session on protected dashboard pages
async function checkAuth(requiredRole) {
    const result = await apiCall('/api/auth/session');

    if (!result.loggedIn) {
        window.location.href = '/html/auth.html';
        return null;
    }

    if (requiredRole && result.role !== requiredRole) {
        showToast('Unauthorized access.', 'error');
        window.location.href = '/html/auth.html';
        return null;
    }

    const userDisplay = document.getElementById('user-display');
    if (userDisplay && result.username) {
        userDisplay.textContent = `${result.username} (${result.role})`;
    }

    return result;
}

// Logout
async function logout() {
    await apiCall('/api/auth/logout', 'POST');
    window._ehmsActiveUser = null;
    window._ehmsActivePrefs = { ...DEFAULT_USER_PREFERENCES };
    const root = document.documentElement;
    root.removeAttribute('data-accent');
    root.removeAttribute('data-density');
    root.removeAttribute('data-font-scale');
    root.removeAttribute('data-reduced-motion');
    window.location.href = '/html/auth.html';
}
