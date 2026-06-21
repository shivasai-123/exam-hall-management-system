// Check for file protocol usage
if (window.location.protocol === 'file:') {
    alert('⚠️ You are opening this file directly! The API will NOT work.\n\nPlease open "http://localhost:3000" in your browser instead.');
}

// Helper to make API calls
async function apiCall(url, method = 'GET', body = null) {
    const options = {
        method,
        headers: {
            'Content-Type': 'application/json'
        }
    };
    if (body) options.body = JSON.stringify(body);

    try {
        const response = await fetch(url, options);
        // Handle unauthorized globally
        if (response.status === 401 || response.status === 403) {
            // Optional: redirect to login if not on login page
            // window.location.href = '/html/index.html'; 
        }
        return await response.json();
    } catch (error) {
        console.error('API Error:', error);
        return { error: 'Network error occurred' };
    }
}

// Handle login forms
function handleLogin(formId, apiEndpoint) {
    const form = document.getElementById(formId);
    if (!form) return;

    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const formData = new FormData(form);
        const data = Object.fromEntries(formData.entries());
        const button = form.querySelector('button[type="submit"]');
        const originalText = button.innerText;

        button.disabled = true;
        button.innerText = 'Logging in...';

        const result = await apiCall(apiEndpoint, 'POST', data);

        if (result.redirect) {
            window.location.href = result.redirect;
        } else {
            alert(result.error || 'Login failed');
            button.disabled = false;
            button.innerText = originalText;
        }
    });
}

// Check session on dashboard pages
// Check session on dashboard pages
async function checkAuth(requiredRole) {
    // Note: Route changed to /api/auth/session in consoliated routes
    const result = await apiCall('/api/auth/session');

    if (!result.loggedIn) {
        window.location.href = '/html/auth.html';
        return null;
    }

    // If strict role check is needed (e.g. trying to access admin features via console)
    if (requiredRole && result.role !== requiredRole) {
        alert('Unauthorized access');
        window.location.href = '/html/auth.html';
        return null;
    }

    // Update UI with user info
    const userDisplay = document.getElementById('user-display');
    if (userDisplay && result.username) {
        userDisplay.innerText = `Welcome, ${result.username}`;
    }

    return result; // Return full session info for usage
}

// Logout function
async function logout() {
    await apiCall('/api/auth/logout');
    window.location.href = '/html/auth.html';
}
