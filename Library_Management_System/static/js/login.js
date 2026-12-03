/**
 * IRIEEN Library Management System - Landing & Login Controller
 * Server-verified session authentication with hierarchical RBAC
 */

(function () {
    'use strict';

    const REDIRECT_TARGET = '/dashboard';

    document.addEventListener('DOMContentLoaded', async () => {
        if (window.feather) {
            feather.replace();
        }

        const loginForm = document.getElementById('login-form');
        const usernameInput = document.getElementById('username');
        const passwordInput = document.getElementById('password');
        const rememberMeInput = document.getElementById('remember-me');
        const togglePasswordBtn = document.getElementById('btn-toggle-password');
        const submitBtn = document.getElementById('btn-submit-login');
        const errorAlert = document.getElementById('login-error-alert');
        const errorMessage = document.getElementById('login-error-message');
        const maintenanceAlert = document.getElementById('maintenance-alert');

        // Load public system configuration (library name, maintenance banner)
        try {
            const pubRes = await fetch('/api/auth/public-config', { credentials: 'same-origin' });
            if (pubRes.ok) {
                const pubData = await pubRes.json();
                if (pubData.maintenance_mode && maintenanceAlert) {
                    maintenanceAlert.style.display = 'flex';
                    if (window.feather) feather.replace();
                }
            }
        } catch (e) {
            // Non-blocking
        }

        // Verify active server-side session (never trust sessionStorage alone)
        try {
            const meRes = await fetch('/api/auth/me', { credentials: 'same-origin' });
            if (meRes.ok) {
                const meData = await meRes.json();
                if (meData.success && meData.user) {
                    sessionStorage.setItem('irieen_user', JSON.stringify(meData.user));
                    window.location.href = REDIRECT_TARGET;
                    return;
                }
            } else {
                sessionStorage.removeItem('irieen_user');
            }
        } catch (e) {
            sessionStorage.removeItem('irieen_user');
        }

        // Show/Hide Password Toggle
        if (togglePasswordBtn && passwordInput) {
            togglePasswordBtn.addEventListener('click', () => {
                const isPassword = passwordInput.getAttribute('type') === 'password';
                passwordInput.setAttribute('type', isPassword ? 'text' : 'password');

                const eyeIcon = togglePasswordBtn.querySelector('.eye-icon');
                const eyeOffIcon = togglePasswordBtn.querySelector('.eye-off-icon');

                if (eyeIcon && eyeOffIcon) {
                    eyeIcon.style.display = isPassword ? 'none' : 'inline-block';
                    eyeOffIcon.style.display = isPassword ? 'inline-block' : 'none';
                }

                togglePasswordBtn.setAttribute('aria-label', isPassword ? 'Hide password' : 'Show password');
                if (window.feather) feather.replace();
            });
        }

        // Quick-Fill Hierarchy Account Buttons
        document.querySelectorAll('.btn-role-fill').forEach(btn => {
            btn.addEventListener('click', () => {
                const u = btn.getAttribute('data-user') || '';
                const p = btn.getAttribute('data-pass') || '';
                if (usernameInput) usernameInput.value = u;
                if (passwordInput) passwordInput.value = p;
                hideError();
                usernameInput?.focus();
            });
        });

        function showError(msg) {
            if (errorMessage) {
                errorMessage.textContent = msg || 'Invalid username or password.';
            }
            if (errorAlert) {
                errorAlert.classList.add('show');
            }
        }

        function hideError() {
            if (errorAlert) {
                errorAlert.classList.remove('show');
            }
        }

        function resetButton() {
            if (submitBtn) {
                submitBtn.classList.remove('loading');
                submitBtn.disabled = false;
                const btnText = submitBtn.querySelector('.btn-text');
                if (btnText) btnText.textContent = 'Access Management System';
            }
        }

        usernameInput?.addEventListener('input', hideError);
        passwordInput?.addEventListener('input', hideError);

        // Handle Login Submission strictly against backend MySQL + Flask session
        loginForm?.addEventListener('submit', async (e) => {
            e.preventDefault();
            hideError();

            const username = usernameInput ? usernameInput.value.trim() : '';
            const password = passwordInput ? passwordInput.value : '';
            const remember_me = rememberMeInput ? Boolean(rememberMeInput.checked) : true;

            if (!username || !password) {
                showError('Please enter both username and password.');
                if (!username) {
                    usernameInput?.focus();
                } else {
                    passwordInput?.focus();
                }
                return;
            }

            if (submitBtn) {
                submitBtn.classList.add('loading');
                submitBtn.disabled = true;
                const btnText = submitBtn.querySelector('.btn-text');
                if (btnText) btnText.textContent = 'Authenticating...';
            }

            try {
                const response = await fetch('/api/auth/login', {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: {
                        'Content-Type': 'application/json',
                        'Accept': 'application/json'
                    },
                    body: JSON.stringify({ username, password, remember_me })
                });

                const data = await response.json();
                if (response.ok && data.success && data.user) {
                    sessionStorage.setItem('irieen_user', JSON.stringify({
                        ...data.user,
                        loginTime: new Date().toISOString()
                    }));

                    if (submitBtn) {
                        const btnText = submitBtn.querySelector('.btn-text');
                        if (btnText) btnText.textContent = 'Success! Opening Portal...';
                    }

                    setTimeout(() => {
                        window.location.href = REDIRECT_TARGET;
                    }, 300);
                } else {
                    showError(data.error || 'Invalid username or password.');
                    if (passwordInput) {
                        passwordInput.value = '';
                        passwordInput.focus();
                    }
                    resetButton();
                }
            } catch (err) {
                console.error('Login request failed:', err);
                showError('Unable to reach authentication server. Please verify the server is running.');
                resetButton();
            }
        });
    });
})();
