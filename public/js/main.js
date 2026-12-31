// Warn if opened directly via file:// protocol
if (window.location.protocol === 'file:') {
    alert('You are opening this file directly. Please start the server and visit http://localhost:3000 instead.');
}

// Safely escape user-controlled text before injecting into HTML
function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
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
    window.location.href = '/html/auth.html';
}
