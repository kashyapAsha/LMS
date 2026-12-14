/**
 * Athena Library Management System - REST API Client
 */

const API = {
    async request(url, options = {}) {
        try {
            const config = {
                credentials: 'same-origin',
                headers: {
                    'Content-Type': 'application/json',
                    'Accept': 'application/json'
                },
                ...options
            };

            if (config.body && typeof config.body === 'object') {
                config.body = JSON.stringify(config.body);
            }

            const response = await fetch(url, config);
            let data = {};
            try {
                data = await response.json();
            } catch (e) {
                data = { success: false, error: `HTTP error ${response.status}` };
            }

            if (response.status === 401) {
                sessionStorage.removeItem('irieen_user');
                if (!window.location.pathname.endsWith('/login')) {
                    window.location.href = '/login';
                }
                throw new Error(data.error || 'Session expired. Please sign in again.');
            }

            if (!response.ok || data.success === false) {
                throw new Error(data.error || `HTTP error ${response.status}`);
            }

            return data;
        } catch (error) {
            console.error(`API Error [${url}]:`, error);
            throw error;
        }
    },

    // Auth & Session
    getMe() {
        return this.request('/api/auth/me');
    },

    getSidebarCounts() {
        return this.request('/api/sidebar-counts');
    },

    changeOwnPassword(payload) {
        return this.request('/api/auth/change-password', {
            method: 'POST',
            body: payload
        });
    },

    // Dashboard
    getDashboardStats() {
        return this.request('/api/dashboard/stats');
    },

    getDashboardCharts() {
        return this.request('/api/dashboard/charts');
    },

    // Books
    getBooks(params = {}) {
        const query = new URLSearchParams(params).toString();
        return this.request(`/api/books?${query}`);
    },

    getBookDetails(id) {
        return this.request(`/api/books/${id}`);
    },

    addBook(bookData) {
        return this.request('/api/books', {
            method: 'POST',
            body: bookData
        });
    },

    updateBook(id, bookData) {
        return this.request(`/api/books/${id}`, {
            method: 'PUT',
            body: bookData
        });
    },

    deleteBook(id) {
        return this.request(`/api/books/${id}`, {
            method: 'DELETE'
        });
    },

    getCategories() {
        return this.request('/api/categories');
    },

    createCategory(categoryData) {
        return this.request('/api/categories', {
            method: 'POST',
            body: categoryData
        });
    },

    // Members
    getMembers(params = {}) {
        const query = new URLSearchParams(params).toString();
        return this.request(`/api/members?${query}`);
    },

    getMemberProfile(id) {
        return this.request(`/api/members/${id}`);
    },

    registerMember(memberData) {
        return this.request('/api/members', {
            method: 'POST',
            body: memberData
        });
    },

    updateMember(id, memberData) {
        return this.request(`/api/members/${id}`, {
            method: 'PUT',
            body: memberData
        });
    },

    deleteMember(id) {
        return this.request(`/api/members/${id}`, {
            method: 'DELETE'
        });
    },

    // Circulation (Loans)
    getLoans(params = {}) {
        const query = new URLSearchParams(params).toString();
        return this.request(`/api/loans?${query}`);
    },

    issueBook(issueData) {
        return this.request('/api/loans/issue', {
            method: 'POST',
            body: issueData
        });
    },

    returnBook(loanId, returnData = {}) {
        return this.request(`/api/loans/${loanId}/return`, {
            method: 'POST',
            body: returnData
        });
    },

    renewLoan(loanId) {
        return this.request(`/api/loans/${loanId}/renew`, {
            method: 'POST'
        });
    },

    // Fines
    getFines(params = {}) {
        const query = new URLSearchParams(params).toString();
        return this.request(`/api/fines?${query}`);
    },

    payFine(fineId, notes = '') {
        return this.request(`/api/fines/${fineId}/pay`, {
            method: 'POST',
            body: { notes }
        });
    },

    waiveFine(fineId, reason = '') {
        return this.request(`/api/fines/${fineId}/waive`, {
            method: 'POST',
            body: { reason }
        });
    },

    // Audit Logs
    getActivityLogs(params = {}) {
        const query = new URLSearchParams(params).toString();
        return this.request(`/api/activity?${query}`);
    },

    // Users & Hierarchy Management
    getUsers(params = {}) {
        const query = new URLSearchParams(params).toString();
        return this.request(`/api/users?${query}`);
    },

    createUser(userData) {
        return this.request('/api/users', {
            method: 'POST',
            body: userData
        });
    },

    updateUser(id, userData) {
        return this.request(`/api/users/${id}`, {
            method: 'PUT',
            body: userData
        });
    },

    updateUserPermissions(id, permissions) {
        return this.request(`/api/users/${id}/permissions`, {
            method: 'PUT',
            body: { permissions }
        });
    },

    updateUserStatus(id, status) {
        return this.request(`/api/users/${id}/status`, {
            method: 'PATCH',
            body: { status }
        });
    },

    resetUserPassword(id, newPassword) {
        return this.request(`/api/users/${id}/reset-password`, {
            method: 'POST',
            body: { new_password: newPassword }
        });
    },

    deleteUser(id) {
        return this.request(`/api/users/${id}`, {
            method: 'DELETE'
        });
    },

    // Super Admin System Settings & Security
    getAdminSettings() {
        return this.request('/api/admin/settings');
    },

    updateAdminSettings(settingsData) {
        return this.request('/api/admin/settings', {
            method: 'PUT',
            body: settingsData
        });
    }
};

window.API = API;
