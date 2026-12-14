/**
 * Athena Library Management System - Main Application Controller
 */

class LibraryApp {
    constructor() {
        this.state = {
            currentTab: 'dashboard',
            theme: localStorage.getItem('athena_theme') || 'light',
            booksViewMode: 'grid', // 'grid' | 'table'
            books: [],
            members: [],
            categories: [],
            loans: [],
            fines: [],
            users: [],
            currentUser: null,
            effectivePermissions: {},
            permissionsCatalog: [],
            appSettings: {},
            lastChartsData: null,
            selectedCategory: '',
            booksPage: 1,
            booksPerPage: 40,
            booksTotalCount: 0,
            booksPagination: { page: 1, per_page: 40, total: 0, total_pages: 1 },
            loanStatusFilter: 'ALL',
            fineStatusFilter: 'ALL'
        };

        this.searchDebounceTimer = null;
    }

    async init() {
        console.log("Initializing IRIEEN LMS...");

        this.applyTheme(this.state.theme);
        this.initEventListeners();
        this.startClock();

        // Authenticate & fetch authoritative user, role, permissions & settings from server
        try {
            const meRes = await API.getMe();
            if (!meRes.success || !meRes.user) {
                window.location.href = '/login';
                return;
            }
            this.state.currentUser = meRes.user;
            this.state.effectivePermissions = meRes.user.effective_permissions || {};
            this.state.permissionsCatalog = meRes.permissions_catalog || [];
            this.state.appSettings = meRes.settings || {};
            sessionStorage.setItem('irieen_user', JSON.stringify(meRes.user));
        } catch (e) {
            console.warn("Session verification failed, redirecting to login...", e);
            sessionStorage.removeItem('irieen_user');
            window.location.href = '/login';
            return;
        }

        this.renderUserSessionBadge();
        this.applyRoleAndPermissions();

        const hash = window.location.hash.replace('#', '');
        const initialTab = (hash && this.canAccessTab(hash)) ? hash : this.getFirstPermittedTab();

        const initTasks = [];
        if (this.hasAnyPermission(['books.view', 'books.create', 'books.edit', 'dashboard.view', 'circulation.issue'])) {
            initTasks.push(this.loadCategories());
        }
        if (initialTab !== 'dashboard') {
            initTasks.push(this.loadSidebarCounts());
        }
        if (initialTab) {
            initTasks.push(Promise.resolve(this.switchTab(initialTab)));
        }
        await Promise.all(initTasks);

        // Auto refresh dashboard every 45 seconds when permitted & tab is visible
        setInterval(() => {
            if (!document.hidden && this.state.currentTab === 'dashboard' && this.hasPermission('dashboard.view')) {
                this.loadDashboardData(true);
            }
        }, 45000);
    }

    // =========================================================
    // RBAC & PERMISSION HELPERS
    // =========================================================
    isSuperAdmin() {
        return this.state.currentUser?.role === 'SUPER_ADMIN';
    }

    isLibrarian() {
        return this.state.currentUser?.role === 'LIBRARIAN';
    }

    hasPermission(key) {
        if (this.isSuperAdmin()) return true;
        return Boolean(this.state.effectivePermissions?.[key]);
    }

    hasAnyPermission(keys) {
        if (this.isSuperAdmin()) return true;
        return keys.some(k => this.hasPermission(k));
    }

    canAccessTab(tabName) {
        const tabPermMap = {
            dashboard: () => this.hasPermission('dashboard.view'),
            books: () => this.hasPermission('books.view'),
            members: () => this.hasPermission('members.view'),
            circulation: () => this.hasPermission('circulation.view'),
            fines: () => this.hasPermission('fines.view'),
            reports: () => this.hasPermission('reports.view'),
            activity: () => this.hasPermission('activity.view'),
            users: () => this.isSuperAdmin() || (this.isLibrarian() && this.hasAnyPermission(['users.view_staff', 'users.create_staff', 'users.manage_staff', 'users.create_librarian'])),
            settings: () => this.isSuperAdmin(),
        };
        return tabPermMap[tabName] ? tabPermMap[tabName]() : false;
    }

    getFirstPermittedTab() {
        const order = ['dashboard', 'books', 'circulation', 'members', 'fines', 'reports', 'activity', 'users', 'settings'];
        return order.find(t => this.canAccessTab(t)) || null;
    }

    renderUserSessionBadge() {
        const u = this.state.currentUser;
        if (!u) return;
        const avatarEl = document.getElementById('sidebar-user-avatar');
        const nameEl = document.getElementById('sidebar-user-name');
        const roleEl = document.getElementById('sidebar-user-role');
        if (avatarEl) {
            const initials = (u.full_name || u.username || 'U').split(' ').map(s => s[0]).join('').slice(0, 2).toUpperCase();
            avatarEl.textContent = initials;
        }
        if (nameEl) nameEl.textContent = u.full_name || u.username;
        if (roleEl) roleEl.textContent = u.role_label || u.role;
    }

    applyRoleAndPermissions() {
        // 1. Sidebar tab visibility
        const tabs = ['dashboard', 'books', 'members', 'circulation', 'fines', 'reports', 'activity', 'users', 'settings'];
        tabs.forEach(t => {
            const navEl = document.getElementById(`nav-${t}`);
            if (navEl) {
                navEl.style.display = this.canAccessTab(t) ? '' : 'none';
            }
        });

        const adminGroup = document.getElementById('nav-admin-group');
        if (adminGroup) {
            adminGroup.style.display = (this.canAccessTab('users') || this.canAccessTab('settings')) ? '' : 'none';
        }

        // 2. Action & widget level gating via [data-perm] and [data-super-admin]
        document.querySelectorAll('[data-perm]').forEach(el => {
            const permKey = el.getAttribute('data-perm');
            el.style.display = this.hasPermission(permKey) ? '' : 'none';
        });
        document.querySelectorAll('[data-super-admin]').forEach(el => {
            el.style.display = this.isSuperAdmin() ? '' : 'none';
        });

        // 3. Global search bar requires books.view
        const searchBar = document.querySelector('.global-search-bar');
        if (searchBar) {
            searchBar.style.display = this.hasPermission('books.view') ? '' : 'none';
        }

        // 4. Users tab role-specific controls
        const navUsersLabel = document.querySelector('#nav-users .nav-label');
        const createUserBtn = document.getElementById('btn-create-user');
        const createUserLabel = document.getElementById('btn-create-user-label');
        const usersCaption = document.getElementById('users-hierarchy-caption');
        const roleFilter = document.getElementById('users-role-filter');

        if (this.isSuperAdmin()) {
            if (navUsersLabel) navUsersLabel.textContent = 'Librarians & Users';
            if (createUserBtn) createUserBtn.style.display = '';
            if (createUserLabel) createUserLabel.textContent = 'Add Librarian / User';
            if (usersCaption) usersCaption.textContent = 'Super Admin control: add, edit, suspend, reset passwords, or delete Librarians & Staff accounts.';
            if (roleFilter) {
                roleFilter.innerHTML = `
                    <option value="">All Roles</option>
                    <option value="SUPER_ADMIN">Super Admin</option>
                    <option value="LIBRARIAN">Librarian</option>
                    <option value="STAFF">Staff / User</option>
                `;
            }
        } else if (this.isLibrarian()) {
            if (navUsersLabel) navUsersLabel.textContent = 'My Staff Accounts';
            const canCreate = (this.state.appSettings?.allow_librarian_create_staff !== false && this.hasPermission('users.create_staff')) ||
                (this.state.appSettings?.allow_librarian_create_librarian && this.hasPermission('users.create_librarian'));
            if (createUserBtn) createUserBtn.style.display = canCreate ? '' : 'none';
            if (createUserLabel) createUserLabel.textContent = 'Create Staff Account';
            if (usersCaption) usersCaption.textContent = 'Viewing and managing accounts created under your Librarian account within Super Admin policy limits.';
            if (roleFilter) {
                const canLib = this.state.appSettings?.allow_librarian_create_librarian && this.hasPermission('users.create_librarian');
                roleFilter.innerHTML = `
                    <option value="">All My Created Users</option>
                    ${canLib ? '<option value="LIBRARIAN">Librarian</option>' : ''}
                    <option value="STAFF">Staff / User</option>
                `;
            }
        }
    }

    async loadSidebarCounts() {
        try {
            const res = await API.getSidebarCounts();
            if (res.success && res.counts) {
                const c = res.counts;
                if (c.books !== undefined) document.getElementById('badge-total-books').textContent = c.books;
                if (c.members !== undefined) document.getElementById('badge-total-members').textContent = c.members;
                if (c.active_loans !== undefined) document.getElementById('badge-active-loans').textContent = c.active_loans;
                if (c.unpaid_fines !== undefined) document.getElementById('badge-overdue-fines').textContent = `₹${Number(c.unpaid_fines || 0).toFixed(0)}`;
            }
        } catch (e) {
            // Non-blocking
        }
    }

    // =========================================================
    // AUTHENTICATION & LOGOUT
    // =========================================================
    async logout() {
        try {
            await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => {});
        } catch (e) {
            // Ignore network errors during logout
        }
        sessionStorage.removeItem('irieen_user');
        window.location.href = '/login';
    }

    // =========================================================
    // THEME & CLOCK & EVENT LISTENERS
    // =========================================================
    applyTheme(theme) {
        this.state.theme = theme;
        document.documentElement.setAttribute('data-theme', theme);
        localStorage.setItem('athena_theme', theme);
        if (this.state.currentTab === 'dashboard' && this.state.lastChartsData) {
            this.drawCharts(this.state.lastChartsData);
        }
    }

    toggleTheme() {
        const nextTheme = this.state.theme === 'dark' ? 'light' : 'dark';
        this.applyTheme(nextTheme);
        this.showToast(`Switched to ${nextTheme} theme`, 'info');
    }

    startClock() {
        const clockEl = document.getElementById('live-clock');
        if (!clockEl) return;

        const updateTime = () => {
            const now = new Date();
            const timeStr = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
            const dateStr = now.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
            clockEl.innerHTML = `
                <span class="clock-time">${timeStr}</span>
                <span class="clock-date">${dateStr}</span>
            `;
        };
        updateTime();
        setInterval(updateTime, 1000);
    }

    initEventListeners() {
        // Theme toggle button
        document.getElementById('theme-toggle-btn')?.addEventListener('click', () => this.toggleTheme());

        // Quick Issue Nav button
        document.getElementById('btn-quick-issue-nav')?.addEventListener('click', () => this.openIssueModal());

        // Navigation Tabs
        document.querySelectorAll('.sidebar-nav .nav-item').forEach(item => {
            item.addEventListener('click', (e) => {
                e.preventDefault();
                const tab = item.getAttribute('data-tab');
                this.switchTab(tab);
            });
        });

        // Global Search shortcut (Cmd+K / Ctrl+K)
        window.addEventListener('keydown', (e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
                e.preventDefault();
                const globalSearch = document.getElementById('global-search-input');
                if (globalSearch) {
                    globalSearch.focus();
                    globalSearch.select();
                }
            }
            if (e.key === 'Escape') {
                this.closeAllModals();
            }
        });

        // Global Search Input
        const globalSearch = document.getElementById('global-search-input');
        if (globalSearch) {
            globalSearch.addEventListener('input', (e) => {
                const term = e.target.value.trim();
                if (term.length > 1) {
                    this.switchTab('books');
                    const bookSearch = document.getElementById('books-search-input');
                    if (bookSearch) {
                        bookSearch.value = term;
                        this.state.booksPage = 1;
                        this.filterBooks();
                    }
                }
            });
        }

        // View Mode Toggles (Grid / Table)
        document.getElementById('view-mode-grid')?.addEventListener('click', () => this.setBooksViewMode('grid'));
        document.getElementById('view-mode-table')?.addEventListener('click', () => this.setBooksViewMode('table'));

        // Books Filters
        document.getElementById('books-search-input')?.addEventListener('input', () => this.debounceSearch(() => {
            this.state.booksPage = 1;
            this.filterBooks();
        }));
        document.getElementById('books-category-filter')?.addEventListener('change', (e) => {
            this.state.selectedCategory = e.target.value;
            this.state.booksPage = 1;
            this.renderCategoryChips();
            this.filterBooks();
        });
        document.getElementById('books-avail-filter')?.addEventListener('change', () => {
            this.state.booksPage = 1;
            this.filterBooks();
        });
        document.getElementById('books-sort-filter')?.addEventListener('change', () => {
            this.state.booksPage = 1;
            this.filterBooks();
        });

        // Members Filters
        document.getElementById('members-search-input')?.addEventListener('input', () => this.debounceSearch(() => this.filterMembers()));
        document.getElementById('members-type-filter')?.addEventListener('change', () => this.filterMembers());
        document.getElementById('members-status-filter')?.addEventListener('change', () => this.filterMembers());

        // Loans Filters
        document.getElementById('loans-search-input')?.addEventListener('input', () => this.debounceSearch(() => this.filterLoans()));
        document.querySelectorAll('#loan-status-tabs .filter-tab-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                document.querySelectorAll('#loan-status-tabs .filter-tab-btn').forEach(b => b.classList.remove('active'));
                btn.classList.add('active');
                this.state.loanStatusFilter = btn.getAttribute('data-status');
                this.filterLoans();
            });
        });

        // Fines Filters
        document.getElementById('fines-search-input')?.addEventListener('input', () => this.debounceSearch(() => this.filterFines()));
        document.querySelectorAll('#fine-status-tabs .filter-tab-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                document.querySelectorAll('#fine-status-tabs .filter-tab-btn').forEach(b => b.classList.remove('active'));
                btn.classList.add('active');
                this.state.fineStatusFilter = btn.getAttribute('data-status');
                this.filterFines();
            });
        });

        // Users & Access Control Filters
        document.getElementById('users-search-input')?.addEventListener('input', () => this.debounceSearch(() => this.filterUsers()));
        document.getElementById('users-role-filter')?.addEventListener('change', () => this.filterUsers());
        document.getElementById('users-status-filter')?.addEventListener('change', () => this.filterUsers());

        // Duration select in Issue modal
        document.getElementById('issue-days-input')?.addEventListener('change', () => this.updateIssueDueDatePreview());

        // Mobile Sidebar Toggle
        /*const mobileToggle = document.getElementById('mobile-menu-toggle');
        const sidebar = document.getElementById('sidebar');
        if (mobileToggle && sidebar) {
            mobileToggle.addEventListener('click', () => sidebar.classList.toggle('open'));
        }*/
        /*const mobileToggle = document.getElementById('mobile-menu-toggle');
        const desktopToggle = document.getElementById('btn-sidebar-collapse');
        const sidebar = document.getElementById('sidebar');


        if (mobileToggle && sidebar) {
            mobileToggle.addEventListener('click', () => sidebar.classList.toggle('collapsed'));
        }


        if (desktopToggle && sidebar) {
            desktopToggle.addEventListener('click', () => sidebar.classList.toggle('collapsed'));
        }*/
        // =========================================================
        // SIDEBAR TOGGLE
        // =========================================================
        //newly added code for sidebar collapse//
        const mobileToggle = document.getElementById('mobile-menu-toggle');
        const desktopToggle = document.getElementById('btn-sidebar-collapse');
        const sidebar = document.getElementById('sidebar');

        // Mobile sidebar
        if (mobileToggle && sidebar) {
            mobileToggle.addEventListener('click', () => {
                sidebar.classList.toggle('open');
            });
        }

        // Desktop sidebar collapse
        if (desktopToggle && sidebar) {
            desktopToggle.addEventListener('click', () => {
                sidebar.classList.toggle('collapsed');

                // Change arrow direction
                const icon = desktopToggle.querySelector('svg');

                if (sidebar.classList.contains('collapsed')) {
                    desktopToggle.setAttribute('aria-label', 'Expand Sidebar');

                    if (icon) {
                        icon.outerHTML = '<i data-feather="chevron-right"></i>';
                    }
                } else {
                    desktopToggle.setAttribute('aria-label', 'Collapse Sidebar');

                    if (icon) {
                        icon.outerHTML = '<i data-feather="chevron-left"></i>';
                    }
                }

                if (window.feather) {
                    feather.replace();
                }
            });
        }

        // Close modal on backdrop click
        document.querySelectorAll('.modal-backdrop').forEach(backdrop => {
            backdrop.addEventListener('click', (e) => {
                if (e.target === backdrop) {
                    this.closeAllModals();
                }
            });
        });
    }

    debounceSearch(callback, delay = 250) {
        clearTimeout(this.searchDebounceTimer);
        this.searchDebounceTimer = setTimeout(callback, delay);
    }

    // =========================================================
    // TAB ROUTING & SWITCHING
    // =========================================================
    switchTab(tabName, filterOverride = null) {
        if (!this.canAccessTab(tabName)) {
            this.showToast('Access denied: you do not have permission to open that module.', 'warning');
            const fallback = this.getFirstPermittedTab();
            if (fallback && fallback !== tabName) {
                tabName = fallback;
            } else {
                return;
            }
        }

        this.state.currentTab = tabName;
        window.location.hash = tabName;

        // Update sidebar active link
        document.querySelectorAll('.sidebar-nav .nav-item').forEach(item => {
            if (item.getAttribute('data-tab') === tabName) {
                item.classList.add('active');
            } else {
                item.classList.remove('active');
            }
        });

        // Update panes
        document.querySelectorAll('.tab-pane').forEach(pane => {
            if (pane.id === `pane-${tabName}`) {
                pane.classList.add('active');
            } else {
                pane.classList.remove('active');
            }
        });

        // Update page title
        const titles = {
            'dashboard': { title: 'Dashboard Overview', sub: 'Real-time circulation metrics and library operations' },
            'books': { title: 'Books Catalog', sub: 'Manage titles, authors, ISBNs, categories and inventory' },
            'members': { title: 'Members Directory', sub: 'Patron registration, membership levels and account records' },
            'circulation': { title: 'Issue & Return Desk', sub: 'Track active loans, return check-ins and due dates' },
            'fines': { title: 'Fines & Dues Ledger', sub: 'Monitor overdue penalties, payments and fee waivers' },
            'reports': { title: 'Reports & Exports', sub: 'Instant CSV data downloads and library spreadsheets' },
            'activity': { title: 'Audit Trail Logs', sub: 'Full history of library transactions and administrative actions' },
            'users': { title: 'User & Access Control', sub: 'Hierarchical account registration, permission matrix, and access governance' },
            'settings': { title: 'System Settings & Security', sub: 'Super Admin application rules, delegation policies, and security controls' }
        };

        const t = titles[tabName] || { title: 'Library Management', sub: '' };
        document.getElementById('current-page-title').textContent = t.title;
        document.getElementById('current-page-subtitle').textContent = t.sub;

        // Load specific tab data
        if (tabName === 'dashboard') {
            this.loadDashboardData();
        } else if (tabName === 'books') {
            this.loadBooks();
        } else if (tabName === 'members') {
            this.loadMembers();
        } else if (tabName === 'circulation') {
            if (filterOverride) {
                this.state.loanStatusFilter = filterOverride;
                document.querySelectorAll('#loan-status-tabs .filter-tab-btn').forEach(btn => {
                    btn.classList.toggle('active', btn.getAttribute('data-status') === filterOverride);
                });
            }
            this.loadLoans();
        } else if (tabName === 'fines') {
            this.loadFines();
        } else if (tabName === 'activity') {
            this.loadAuditLogs();
        } else if (tabName === 'users') {
            this.loadUsers();
        } else if (tabName === 'settings') {
            this.loadAdminSettings();
        }

        // Re-render Feather icons
        if (window.feather) feather.replace();
    }

    // =========================================================
    // 1. DASHBOARD CONTROLLER
    // =========================================================
    async loadDashboardData(silent = false) {
        if (!this.hasPermission('dashboard.view')) {
            await this.loadSidebarCounts();
            return;
        }
        try {
            const [res] = await Promise.all([
                API.getDashboardStats(),
                this.refreshCharts()
            ]);
            if (!res || !res.success) return;

            const { books, members, loans, fines, recent_activities, critical_overdue } = res.data;

            // Update top cards
            document.getElementById('stat-total-books').textContent = books.total_copies || 0;
            document.getElementById('stat-available-copies').textContent = books.available_copies || 0;

            document.getElementById('stat-active-loans').textContent = loans.active_loans || 0;
            document.getElementById('stat-returned-loans').textContent = loans.returned_loans || 0;

            document.getElementById('stat-overdue-loans').textContent = loans.overdue_loans || 0;
            document.getElementById('stat-unpaid-fines').textContent = `₹${(fines.total_unpaid_fines || 0).toFixed(2)}`;

            document.getElementById('stat-total-members').textContent = members.total_members || 0;
            document.getElementById('stat-active-members').textContent = members.active_members || 0;

            // Update sidebar badge pills
            document.getElementById('badge-total-books').textContent = books.total_unique_books || 0;
            document.getElementById('badge-total-members').textContent = members.total_members || 0;
            document.getElementById('badge-active-loans').textContent = loans.active_loans || 0;
            document.getElementById('badge-overdue-fines').textContent = `₹${(fines.total_unpaid_fines || 0).toFixed(0)}`;

            // Render Overdue alert table
            const overdueTbody = document.getElementById('dashboard-overdue-tbody');
            if (overdueTbody) {
                if (!critical_overdue || critical_overdue.length === 0) {
                    overdueTbody.innerHTML = `
                        <tr>
                            <td colspan="7" class="text-center py-4 text-emerald">
                                <i data-feather="check-circle" style="width:16px;height:16px;vertical-align:middle;"></i> All loans are currently within their due dates!
                            </td>
                        </tr>
                    `;
                } else {
                    overdueTbody.innerHTML = critical_overdue.map(item => `
                        <tr>
                            <td><code>${item.loan_code}</code></td>
                            <td><strong>${this.escapeHtml(item.book_title)}</strong></td>
                            <td>
                                <div>${this.escapeHtml(item.member_name)}</div>
                                <small class="text-muted">${this.escapeHtml(item.member_phone)}</small>
                            </td>
                            <td>${item.due_date}</td>
                            <td><span class="badge-status overdue">${item.days_overdue} days Overdue</span></td>
                            <td><strong class="text-danger">₹${Number(item.fine_amount || 0).toFixed(2)}</strong></td>
                            <td>
                                ${this.hasPermission('circulation.return')
                                    ? `<button class="btn-sm btn-emerald" onclick="app.openReturnModal(${item.id})">Return</button>`
                                    : `<span class="text-muted" style="font-size:0.75rem;">Overdue</span>`}
                            </td>
                        </tr>
                    `).join('');
                }
            }

            // Render Recent audit feed
            const feedContainer = document.getElementById('dashboard-feed-list');
            if (feedContainer && recent_activities) {
                feedContainer.innerHTML = recent_activities.map(act => `
                    <div class="feed-item">
                        <div class="feed-item-icon"><i data-feather="bell"></i></div>
                        <div class="feed-item-text">
                            <div>${this.escapeHtml(act.description)}</div>
                            <div class="feed-item-time">${this.formatDateTime(act.created_at)}</div>
                        </div>
                    </div>
                `).join('');
            }

            if (window.feather) feather.replace();
        } catch (error) {
            console.error("Failed to load dashboard data:", error);
            if (!silent) this.showToast("Failed to fetch dashboard metrics", "error");
        }
    }

    drawCharts(chartData) {
        if (!chartData) return;
        LMSCharts.renderCategoryDonut('categoryDonutChart', 'category-legend-container', chartData.categories || []);
        LMSCharts.renderCirculationTrend('circulationTrendChart', chartData.monthly_trends || []);
    }

    async refreshCharts() {
        try {
            const chartRes = await API.getDashboardCharts();
            if (chartRes.success) {
                this.state.lastChartsData = chartRes;
                this.drawCharts(chartRes);
            }
        } catch (e) {
            console.warn("Chart refresh notice:", e);
        }
    }

    // =========================================================
    // 2. BOOKS CONTROLLER
    // =========================================================
    async loadCategories() {
        try {
            const res = await API.getCategories();
            if (res.success) {
                this.state.categories = res.data || [];

                // Populate category dropdowns
                const filterSelect = document.getElementById('books-category-filter');
                const modalSelect = document.getElementById('book-category-input');

                if (filterSelect) {
                    filterSelect.innerHTML = '<option value="">All Categories</option>' +
                        this.state.categories.map(c => `<option value="${c.id}">${c.name}</option>`).join('');
                }

                if (modalSelect) {
                    modalSelect.innerHTML = '<option value="">-- Select Category --</option>' +
                        this.state.categories.map(c => `<option value="${c.id}">${c.name}</option>`).join('');
                }

                this.renderCategoryChips();
            }
        } catch (e) {
            console.error("Error loading categories:", e);
        }
    }

    renderCategoryChips() {
        const chipsContainer = document.getElementById('books-category-chips');
        if (!chipsContainer) return;

        const allCount = this.state.booksTotalCount || this.state.booksPagination?.total || this.state.books.length || 0;
        chipsContainer.innerHTML = `
            <button class="chip-btn ${this.state.selectedCategory === '' ? 'active' : ''}" onclick="app.selectCategoryChip('')">
                <i data-feather="layers"></i> All (${allCount})
            </button>
            ${this.state.categories.map(c => `
                <button class="chip-btn ${this.state.selectedCategory == c.id ? 'active' : ''}" onclick="app.selectCategoryChip('${c.id}')">
                    <span style="width:8px;height:8px;border-radius:50%;background:${c.color || '#6366f1'};display:inline-block;"></span>
                    ${c.name}
                </button>
            `).join('')}
        `;
        if (window.feather) feather.replace();
    }

    selectCategoryChip(categoryId) {
        this.state.selectedCategory = categoryId;
        this.state.booksPage = 1;
        const filterSelect = document.getElementById('books-category-filter');
        if (filterSelect) filterSelect.value = categoryId;
        this.renderCategoryChips();
        this.filterBooks();
    }

    setBooksViewMode(mode) {
        this.state.booksViewMode = mode;
        document.getElementById('view-mode-grid')?.classList.toggle('active', mode === 'grid');
        document.getElementById('view-mode-table')?.classList.toggle('active', mode === 'table');
        document.getElementById('books-grid-view')?.classList.toggle('d-none', mode !== 'grid');
        document.getElementById('books-table-view')?.classList.toggle('d-none', mode !== 'table');
        this.renderBooks();
    }

    async loadBooks() {
        await this.filterBooks();
    }

    async filterBooks() {
        try {
            const search = document.getElementById('books-search-input')?.value.trim() || '';
            const category_id = this.state.selectedCategory || document.getElementById('books-category-filter')?.value || '';
            const availability = document.getElementById('books-avail-filter')?.value || 'all';
            const sort_by = document.getElementById('books-sort-filter')?.value || 'newest';

            const res = await API.getBooks({
                search,
                category_id,
                availability,
                sort_by,
                page: this.state.booksPage,
                per_page: this.state.booksPerPage
            });
            if (res.success) {
                this.state.books = res.data || [];
                this.state.booksPagination = res.pagination || {
                    page: this.state.booksPage,
                    per_page: this.state.booksPerPage,
                    total: this.state.books.length,
                    total_pages: 1
                };
                this.state.booksPage = this.state.booksPagination.page || 1;
                if (!search && !category_id && availability === 'all') {
                    this.state.booksTotalCount = this.state.booksPagination.total;
                }
                this.renderCategoryChips();
                this.renderBooks();
                this.renderBooksPagination();
            }
        } catch (error) {
            console.error("Failed to fetch books:", error);
            this.showToast("Could not load books catalog", "error");
        }
    }

    goToBooksPage(page) {
        const totalPages = this.state.booksPagination?.total_pages || 1;
        const target = Math.max(1, Math.min(Number(page) || 1, totalPages));
        if (target === this.state.booksPage) return;
        this.state.booksPage = target;
        this.filterBooks();
        document.getElementById('pane-books')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    renderBooksPagination() {
        const bar = document.getElementById('books-pagination-bar');
        if (!bar) return;

        const pagination = this.state.booksPagination || {};
        const total = Number(pagination.total || 0);
        const perPage = Number(pagination.per_page || this.state.booksPerPage || 40);
        const totalPages = Number(pagination.total_pages || 1);
        const current = Number(pagination.page || 1);

        if (total === 0) {
            bar.innerHTML = '';
            bar.style.display = 'none';
            return;
        }

        bar.style.display = '';
        const start = ((current - 1) * perPage) + 1;
        const end = Math.min(current * perPage, total);

        const pages = [];
        for (let p = 1; p <= totalPages; p++) {
            const nearCurrent = Math.abs(p - current) <= 1;
            const nearStart = current <= 3 && p <= 5;
            const nearEnd = current >= totalPages - 2 && p >= totalPages - 4;
            if (p === 1 || p === totalPages || nearCurrent || nearStart || nearEnd) {
                pages.push(p);
            }
        }

        let pageButtons = '';
        let prev = 0;
        for (const p of pages) {
            if (prev && p - prev > 1) {
                pageButtons += '<span class="page-ellipsis">...</span>';
            }
            pageButtons += `<button type="button" class="page-btn ${p === current ? 'active' : ''}" onclick="app.goToBooksPage(${p})">${p}</button>`;
            prev = p;
        }

        bar.innerHTML = `
            <div class="pagination-info">Showing <strong>${start}–${end}</strong> of <strong>${total}</strong> books</div>
            <div class="pagination-controls">
                <button type="button" class="page-btn" ${current <= 1 ? 'disabled' : ''} onclick="app.goToBooksPage(${current - 1})">Previous</button>
                ${pageButtons}
                <button type="button" class="page-btn" ${current >= totalPages ? 'disabled' : ''} onclick="app.goToBooksPage(${current + 1})">Next</button>
            </div>
        `;
    }

    renderBooks() {
        const books = this.state.books;

        // 1. Render Grid View
        const gridView = document.getElementById('books-grid-view');
        if (gridView) {
            if (books.length === 0) {
                gridView.innerHTML = `
                      <div class="col-12 text-center py-5 d-flex flex-column align-items-center justify-content-center" style="min-height: 300px; width: 100%;">
                          <p class="text-muted fs-5 m-0">No books found matching the current search criteria.</p>
                      </div>
                  `;

            } else {
                gridView.innerHTML = books.map(b => {
                    const avail = Number(b.available_copies);
                    const total = Number(b.total_copies);
                    const percentage = total > 0 ? (avail / total) * 100 : 0;
                    const fillClass = avail === 0 ? 'empty' : (avail === 1 ? 'low' : '');

                    return `
                        <div class="book-card">
                            <div class="book-card-header" style="background:${b.cover_color || '#3b82f6'};">
                                <span class="book-cover-badge">${b.category_name || 'General'}</span>
                                <span class="book-shelf-tag">${this.escapeHtml(b.shelf_location || 'Shelf A')}</span>
                            </div>
                            <div class="book-card-body">
                                <h4 class="book-title" title="${this.escapeHtml(b.title)}">${this.escapeHtml(b.title)}</h4>
                                <div class="book-author">by ${this.escapeHtml(b.author)}</div>
                                
                                <div class="book-meta-row">
                                    <span>ISBN: <code>${b.isbn}</code></span>
                                    <span>Year: ${b.publication_year || 'N/A'}</span>
                                </div>

                                <div class="book-stock-progress">
                                    <div class="stock-label-row">
                                        <span>Stock Availability:</span>
                                        <strong>${avail} of ${total} Copies</strong>
                                    </div>
                                    <div class="stock-bar-track">
                                        <div class="stock-bar-fill ${fillClass}" style="width: ${percentage}%"></div>
                                    </div>
                                </div>

                                <div class="book-card-footer">
                                    <button class="btn-sm btn-outline" onclick="app.viewBookDetails(${b.id})">
                                        <i data-feather="info"></i> Details
                                    </button>
                                    <div class="btn-group-actions">
                                        ${this.hasPermission('books.edit') ? `
                                        <button class="btn-action-icon" title="Edit Book" onclick="app.openBookModal(${b.id})">
                                            <i data-feather="edit-2"></i>
                                        </button>` : ''}
                                        ${this.hasPermission('books.delete') ? `
                                        <button class="btn-action-icon text-danger" title="Delete Book" onclick="app.deleteBook(${b.id})">
                                            <i data-feather="trash-2"></i>
                                        </button>` : ''}
                                    </div>
                                </div>
                            </div>
                        </div>
                    `;
                }).join('');
            }
        }

        // 2. Render Table View
        const tbody = document.getElementById('books-table-tbody');
        if (tbody) {
            if (books.length === 0) {
                tbody.innerHTML = '<tr><td colspan="8" class="text-center py-4">No books match your filters.</td></tr>';
            } else {
                tbody.innerHTML = books.map(b => `
                    <tr>
                        <td>
                            <div style="width:24px;height:32px;border-radius:3px;background:${b.cover_color || '#6366f1'};"></div>
                        </td>
                        <td>
                            <strong>${this.escapeHtml(b.title)}</strong>
                            <div class="text-muted" style="font-size:0.75rem;">${this.escapeHtml(b.publisher || '')} ${b.publication_year ? `(${b.publication_year})` : ''}</div>
                        </td>
                        <td>${this.escapeHtml(b.author)}</td>
                        <td><span class="badge-status active">${this.escapeHtml(b.category_name || 'General')}</span></td>
                        <td><code>${b.isbn}</code></td>
                        <td>${this.escapeHtml(b.shelf_location || '-')}</td>
                        <td>
                            <strong>${b.available_copies}</strong> / ${b.total_copies}
                        </td>
                        <td>
                            <div class="btn-group-actions">
                                <button class="btn-action-icon" title="View Details" onclick="app.viewBookDetails(${b.id})"><i data-feather="eye"></i></button>
                                ${this.hasPermission('books.edit') ? `<button class="btn-action-icon" title="Edit" onclick="app.openBookModal(${b.id})"><i data-feather="edit-2"></i></button>` : ''}
                                ${this.hasPermission('books.delete') ? `<button class="btn-action-icon text-danger" title="Delete" onclick="app.deleteBook(${b.id})"><i data-feather="trash-2"></i></button>` : ''}
                            </div>
                        </td>
                    </tr>
                `).join('');
            }
        }

        if (window.feather) feather.replace();
    }

    openBookModal(bookId = null) {
        const modal = document.getElementById('modal-book');
        const titleEl = document.getElementById('modal-book-title');
        const form = document.getElementById('form-book');
        if (!modal || !form) return;

        form.reset();
        document.getElementById('book-id').value = '';

        if (bookId) {
            const book = this.state.books.find(b => b.id === bookId);
            if (book) {
                titleEl.textContent = 'Edit Book Details';
                document.getElementById('book-id').value = book.id;
                document.getElementById('book-title-input').value = book.title;
                document.getElementById('book-author-input').value = book.author;
                document.getElementById('book-isbn-input').value = book.isbn;
                document.getElementById('book-category-input').value = book.category_id || '';
                document.getElementById('book-publisher-input').value = book.publisher || '';
                document.getElementById('book-year-input').value = book.publication_year || '';
                document.getElementById('book-copies-input').value = book.total_copies;
                document.getElementById('book-shelf-input').value = book.shelf_location || '';
                document.getElementById('book-desc-input').value = book.description || '';

                const colorRadio = form.querySelector(`input[name="book-color"][value="${book.cover_color}"]`);
                if (colorRadio) colorRadio.checked = true;
            }
        } else {
            titleEl.textContent = 'Add New Book to Catalog';
            document.getElementById('book-copies-input').value = '3';
        }

        modal.classList.add('open');
    }

    async handleBookSubmit(e) {
        e.preventDefault();
        const bookId = document.getElementById('book-id').value;
        const colorRadio = document.querySelector('input[name="book-color"]:checked');

        const payload = {
            title: document.getElementById('book-title-input').value.trim(),
            author: document.getElementById('book-author-input').value.trim(),
            isbn: document.getElementById('book-isbn-input').value.trim(),
            category_id: document.getElementById('book-category-input').value || null,
            publisher: document.getElementById('book-publisher-input').value.trim() || null,
            publication_year: document.getElementById('book-year-input').value || null,
            total_copies: parseInt(document.getElementById('book-copies-input').value, 10),
            shelf_location: document.getElementById('book-shelf-input').value.trim() || 'Section A',
            description: document.getElementById('book-desc-input').value.trim() || null,
            cover_color: colorRadio ? colorRadio.value : '#3b82f6'
        };

        try {
            if (bookId) {
                await API.updateBook(bookId, payload);
                this.showToast('Book updated successfully!', 'success');
            } else {
                await API.addBook(payload);
                this.showToast('New book added to library!', 'success');
            }

            this.closeModal('modal-book');
            await this.filterBooks();
            this.loadDashboardData(true);
        } catch (error) {
            this.showToast(error.message, 'error');
        }
    }


    async deleteBook(bookId) {
        const book = this.state.books.find(b => b.id === bookId);
        const name = book ? `"${book.title}"` : 'this book';

        if (!confirm(`Are you sure you want to delete ${name} from catalog?`)) {
            return;
        }

        try {
            await API.deleteBook(bookId);
            this.showToast('Book deleted successfully', 'success');
            await this.filterBooks();
            this.loadDashboardData(true);
        } catch (error) {
            this.showToast(error.message, 'error');
        }
    }


    async viewBookDetails(bookId) {
        try {
            const res = await API.getBookDetails(bookId);
            if (!res.success) return;

            const { data: book, history } = res;
            const contentEl = document.getElementById('modal-book-details-content');
            if (!contentEl) return;

            contentEl.innerHTML = `
                <div style="display:flex;gap:20px;margin-bottom:20px;">
                    <div style="width:120px;height:160px;border-radius:8px;background:${book.cover_color || '#3b82f6'};display:flex;align-items:center;justify-content:center;color:#fff;font-size:2rem;box-shadow:var(--shadow-md);">
                        <i data-feather="book-open"></i>
                    </div>
                    <div style="flex:1;">
                        <h3 style="margin-bottom:4px;">${this.escapeHtml(book.title)}</h3>
                        <div class="text-secondary" style="font-size:0.95rem;margin-bottom:8px;">by <strong>${this.escapeHtml(book.author)}</strong></div>
                        <div style="display:flex;gap:12px;flex-wrap:wrap;font-size:0.82rem;margin-bottom:12px;">
                            <span>Category: <strong>${this.escapeHtml(book.category_name || 'General')}</strong></span>
                            <span>ISBN: <code>${book.isbn}</code></span>
                            <span>Shelf: <strong>${this.escapeHtml(book.shelf_location || 'N/A')}</strong></span>
                        </div>
                        <p style="font-size:0.85rem;color:var(--text-secondary);line-height:1.5;">${this.escapeHtml(book.description || 'No detailed overview provided.')}</p>
                    </div>
                </div>

                <h4 style="font-size:0.95rem;margin-bottom:10px;border-bottom:1px solid var(--border-glass);padding-bottom:6px;">Circulation History for this Book</h4>
                <div class="table-responsive">
                    <table class="data-table">
                        <thead>
                            <tr>
                                <th>Borrower</th>
                                <th>Issue Date</th>
                                <th>Due Date</th>
                                <th>Return Date</th>
                                <th>Status</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${(!history || history.length === 0) ? '<tr><td colspan="5" class="text-center py-2">No borrowing records yet.</td></tr>' : history.map(h => `
                                <tr>
                                    <td><strong>${this.escapeHtml(h.member_name)}</strong> (<code>${h.member_code}</code>)</td>
                                    <td>${h.issue_date}</td>
                                    <td>${h.due_date}</td>
                                    <td>${h.return_date || '-'}</td>
                                    <td><span class="badge-status ${h.status.toLowerCase()}">${h.status}</span></td>
                                </tr>
                            `).join('')}
                        </tbody>
                    </table>
                </div>
            `;

            document.getElementById('modal-book-details')?.classList.add('open');
            if (window.feather) feather.replace();
        } catch (e) {
            this.showToast("Could not load book details", "error");
        }
    }

    // =========================================================
    // 3. MEMBERS CONTROLLER
    // =========================================================
    async loadMembers() {
        await this.filterMembers();
    }

    async filterMembers() {
        try {
            const search = document.getElementById('members-search-input')?.value.trim() || '';
            const membership_type = document.getElementById('members-type-filter')?.value || '';
            const status = document.getElementById('members-status-filter')?.value || '';

            const res = await API.getMembers({ search, membership_type, status });
            if (res.success) {
                this.state.members = res.data || [];
                this.renderMembers();
            }
        } catch (error) {
            console.error("Failed to load members:", error);
            this.showToast("Could not fetch members directory", "error");
        }
    }

    renderMembers() {
        const tbody = document.getElementById('members-table-tbody');
        if (!tbody) return;

        const members = this.state.members;
        if (members.length === 0) {
            tbody.innerHTML = '<tr><td colspan="8" class="text-center py-4">No members found matching query.</td></tr>';
            return;
        }

        tbody.innerHTML = members.map(m => `
            <tr>
                <td><code>${m.member_code}</code></td>
                <td>
                    <strong>${this.escapeHtml(m.full_name)}</strong>
                    <div style="font-size:0.75rem;color:var(--text-muted);">Emp ID: ${this.escapeHtml(m.email)} | ${this.escapeHtml(m.phone)}</div>
                    ${(m.designation || m.railway_zone_division) ? `<div style="font-size:0.73rem;color:var(--text-secondary);">${this.escapeHtml([m.designation, m.railway_zone_division].filter(Boolean).join(' • '))}</div>` : ''}
                </td>
                <td><span class="badge-status active">${m.membership_type}</span></td>
                <td>
                    <strong>${m.active_loans_count || 0}</strong> / ${m.max_books_allowed}
                </td>
                <td>
                    <strong class="${Number(m.unpaid_fines_total) > 0 ? 'text-danger' : ''}">₹${Number(m.unpaid_fines_total || 0).toFixed(2)}</strong>
                </td>
                <td>
                    <span class="badge-status ${m.status.toLowerCase()}">${m.status}</span>
                </td>
                <td>${m.joined_date}</td>
                <td>
                    <div class="btn-group-actions">
                        ${this.hasPermission('members.edit') ? `<button class="btn-action-icon" title="Edit Profile" onclick="app.openMemberModal(${m.id})"><i data-feather="edit-2"></i></button>` : ''}
                        ${this.hasPermission('members.delete') ? `<button class="btn-action-icon text-danger" title="Remove Member" onclick="app.deleteMember(${m.id})"><i data-feather="user-x"></i></button>` : ''}
                        ${(!this.hasPermission('members.edit') && !this.hasPermission('members.delete')) ? `<span class="text-muted" style="font-size:0.75rem;">View Only</span>` : ''}
                    </div>
                </td>
            </tr>
        `).join('');

        if (window.feather) feather.replace();
    }

    openMemberModal(memberId = null) {
        const modal = document.getElementById('modal-member');
        const titleEl = document.getElementById('modal-member-title');
        const submitBtn = document.getElementById('btn-submit-member');
        const form = document.getElementById('form-member');
        if (!modal || !form) return;

        form.reset();
        document.getElementById('member-id').value = '';

        if (memberId) {
            const member = this.state.members.find(m => m.id === memberId);
            if (member) {
                titleEl.textContent = 'Edit Member Profile';
                if (submitBtn) submitBtn.textContent = 'Save Changes';
                document.getElementById('member-id').value = member.id;
                document.getElementById('member-name-input').value = member.full_name;
                document.getElementById('member-email-input').value = member.email;
                document.getElementById('member-phone-input').value = member.phone;
                document.getElementById('member-designation-input').value = member.designation || '';
                document.getElementById('member-zone-input').value = member.railway_zone_division || '';
                document.getElementById('member-address-input').value = member.address || '';
                document.getElementById('member-type-input').value = member.membership_type;
                document.getElementById('member-max-input').value = member.max_books_allowed;
                document.getElementById('member-status-input').value = member.status;
            }
        } else {
            titleEl.textContent = 'Register New Library Member';
            if (submitBtn) submitBtn.textContent = 'Register Member';
            document.getElementById('member-type-input').value = 'Student';
            document.getElementById('member-max-input').value = '5';
            document.getElementById('member-status-input').value = 'Active';
        }

        modal.classList.add('open');
    }

    handleMembershipTypeChange() {
        const type = document.getElementById('member-type-input').value;
        const limits = { 'Student': 5, 'Faculty': 10, 'Premium': 8, 'Standard': 3 };
        document.getElementById('member-max-input').value = limits[type] || 3;
    }

    async handleMemberSubmit(e) {
        e.preventDefault();
        const memberId = document.getElementById('member-id').value;

        const payload = {
            full_name: document.getElementById('member-name-input').value.trim(),
            emp_id: document.getElementById('member-email-input').value.trim(),
            email: document.getElementById('member-email-input').value.trim(),
            phone: document.getElementById('member-phone-input').value.trim(),
            designation: document.getElementById('member-designation-input').value.trim() || null,
            railway_zone_division: document.getElementById('member-zone-input').value.trim() || null,
            address: document.getElementById('member-address-input').value.trim() || null,
            membership_type: document.getElementById('member-type-input').value,
            max_books_allowed: parseInt(document.getElementById('member-max-input').value, 10),
            status: document.getElementById('member-status-input').value
        };

        try {
            if (memberId) {
                await API.updateMember(memberId, payload);
                this.showToast('Member profile updated successfully', 'success');
            } else {
                const res = await API.registerMember(payload);
                this.showToast(`Member registered! ID: ${res.member_code}`, 'success');
            }

            this.closeModal('modal-member');
            await this.filterMembers();
            this.loadDashboardData(true);
        } catch (error) {
            this.showToast(error.message, 'error');
        }
    }


    async deleteMember(memberId) {
        const member = this.state.members.find(m => m.id === memberId);
        const name = member ? `"${member.full_name}"` : 'this member';

        if (!confirm(`Are you sure you want to remove member ${name}?`)) {
            return;
        }

        try {
            await API.deleteMember(memberId);
            this.showToast('Member account removed successfully', 'success');
            await this.filterMembers();
            this.loadDashboardData(true);
        } catch (error) {
            this.showToast(error.message, 'error');
        }
    }


    // =========================================================
    // 4. CIRCULATION (LOANS) CONTROLLER
    // =========================================================
    async loadLoans() {
        await this.filterLoans();
    }

    async filterLoans() {
        try {
            const search = document.getElementById('loans-search-input')?.value.trim() || '';
            const status = this.state.loanStatusFilter || 'ALL';

            const res = await API.getLoans({ search, status });
            if (res.success) {
                this.state.loans = res.data || [];
                this.renderLoans();
            }
        } catch (error) {
            console.error("Failed to load loans:", error);
            this.showToast("Could not load circulation records", "error");
        }
    }

    renderLoans() {
        const tbody = document.getElementById('loans-table-tbody');
        if (!tbody) return;

        const loans = this.state.loans;
        if (loans.length === 0) {
            tbody.innerHTML = '<tr><td colspan="9" class="text-center py-4">No loan records match criteria.</td></tr>';
            return;
        }

        tbody.innerHTML = loans.map(l => {
            const isReturned = l.status === 'RETURNED';
            const isOverdue = l.status === 'OVERDUE';

            return `
                <tr>
                    <td><code>${l.loan_code}</code></td>
                    <td>
                        <strong>${this.escapeHtml(l.book_title)}</strong>
                        <div style="font-size:0.75rem;color:var(--text-muted);">ISBN: ${l.isbn}</div>
                    </td>
                    <td>
                        <strong>${this.escapeHtml(l.member_name)}</strong>
                        <div style="font-size:0.75rem;color:var(--text-muted);">${l.member_code}</div>
                    </td>
                    <td>${l.issue_date}</td>
                    <td>
                        <strong class="${isOverdue ? 'text-danger' : ''}">${l.due_date}</strong>
                    </td>
                    <td>${l.return_date || '-'}</td>
                    <td><span class="badge-status ${l.status.toLowerCase()}">${l.status}</span></td>
                    <td><span class="badge-status active">${l.renew_count || 0} renewals</span></td>
                    <td>
                        <div class="btn-group-actions">
                            ${!isReturned ? `
                                ${this.hasPermission('circulation.return') ? `<button class="btn-sm btn-emerald" onclick="app.openReturnModal(${l.id})">Return</button>` : ''}
                                ${this.hasPermission('circulation.renew') ? `<button class="btn-sm btn-outline" onclick="app.renewLoan(${l.id})" title="Extend loan">Renew</button>` : ''}
                                ${(!this.hasPermission('circulation.return') && !this.hasPermission('circulation.renew')) ? `<span class="text-muted" style="font-size:0.75rem;">View Only</span>` : ''}
                            ` : `
                                <span class="text-muted" style="font-size:0.78rem;">Complete</span>
                            `}
                        </div>
                    </td>
                </tr>
            `;
        }).join('');

        if (window.feather) feather.replace();
    }

    async openIssueModal() {
        const modal = document.getElementById('modal-issue');
        const form = document.getElementById('form-issue');
        if (!modal || !form) return;

        form.reset();

        // Fetch up-to-date available books & active members
        try {
            const [booksRes, membersRes] = await Promise.all([
                API.getBooks({ availability: 'available' }),
                API.getMembers({ status: 'Active' })
            ]);

            const bookSelect = document.getElementById('issue-book-select');
            const memberSelect = document.getElementById('issue-member-select');

            if (bookSelect) {
                bookSelect.innerHTML = '<option value="">-- Choose Available Book --</option>' +
                    (booksRes.data || []).map(b => `<option value="${b.id}">${b.title} (${b.available_copies} available) - ${b.isbn}</option>`).join('');
            }

            if (memberSelect) {
                memberSelect.innerHTML = '<option value="">-- Choose Member --</option>' +
                    (membersRes.data || []).map(m => `<option value="${m.id}">${m.full_name} (${m.member_code}) - ${m.membership_type}</option>`).join('');
            }

            this.updateIssueDueDatePreview();
            modal.classList.add('open');
        } catch (e) {
            this.showToast("Failed to prepare issue desk", "error");
        }
    }

    updateIssueDueDatePreview() {
        const days = parseInt(document.getElementById('issue-days-input')?.value || 14, 10);
        const due = new Date();
        due.setDate(due.getDate() + days);
        const previewEl = document.getElementById('issue-due-date-preview');
        if (previewEl) {
            previewEl.value = due.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
        }
    }

    async handleIssueSubmit(e) {
        e.preventDefault();
        const bookId = document.getElementById('issue-book-select').value;
        const memberId = document.getElementById('issue-member-select').value;
        const loanDays = document.getElementById('issue-days-input').value;
        const notes = document.getElementById('issue-notes-input').value.trim();

        if (!bookId || !memberId) {
            this.showToast('Please select both a book and member', 'warning');
            return;
        }

        try {
            const res = await API.issueBook({
                book_id: parseInt(bookId, 10),
                member_id: parseInt(memberId, 10),
                loan_days: parseInt(loanDays, 10),
                notes
            });

            this.showToast(res.message || 'Book issued successfully!', 'success');
            this.closeModal('modal-issue');

            if (this.state.currentTab === 'circulation') {
                await this.filterLoans();
            }
            this.loadDashboardData(true);
        } catch (error) {
            this.showToast(error.message, 'error');
        }
    }


    openReturnModal(loanId) {
        const loan = (this.state.loans || []).find(l => l.id === loanId);
        const modal = document.getElementById('modal-return');
        if (!modal) return;

        document.getElementById('return-loan-id').value = loanId;

        if (loan) {
            document.getElementById('return-book-title').textContent = loan.book_title;
            document.getElementById('return-member-name').textContent = `${loan.member_name} (${loan.member_code})`;
            document.getElementById('return-due-date').textContent = loan.due_date;

            const due = new Date(loan.due_date);
            const today = new Date();
            today.setHours(0, 0, 0, 0);
            due.setHours(0, 0, 0, 0);

            const diffDays = Math.max(0, Math.floor((today - due) / (1000 * 60 * 60 * 24)));
            const rate = Number(this.state.appSettings?.fine_per_day ?? 1.0);
            const fine = diffDays * rate;

            document.getElementById('return-overdue-days').textContent = diffDays > 0 ? `${diffDays} Days Overdue` : 'On Time';
            document.getElementById('return-fine-amount').textContent = `₹${fine.toFixed(2)}`;
        }

        modal.classList.add('open');
    }

    async confirmReturn() {
        const loanId = document.getElementById('return-loan-id').value;
        const notes = document.getElementById('return-notes-input')?.value || '';

        try {
            const res = await API.returnBook(loanId, { notes });
            this.showToast(res.message || 'Book returned successfully!', 'success');
            this.closeModal('modal-return');

            if (this.state.currentTab === 'circulation') {
                await this.filterLoans();
            }
            this.loadDashboardData(true);
        } catch (error) {
            this.showToast(error.message, 'error');
        }
    }


    async renewLoan(loanId) {
        if (!confirm('Extend this book loan by 14 days?')) return;

        try {
            const res = await API.renewLoan(loanId);
            this.showToast(res.message || 'Loan renewed successfully!', 'success');
            await this.filterLoans();
            this.loadDashboardData(true);
        } catch (error) {
            this.showToast(error.message, 'error');
        }
    }


    // =========================================================
    // 5. FINES CONTROLLER
    // =========================================================
    async loadFines() {
        await this.filterFines();
    }

    async filterFines() {
        try {
            const search = document.getElementById('fines-search-input')?.value.trim() || '';
            const status = this.state.fineStatusFilter || 'ALL';

            const res = await API.getFines({ search, status });
            if (res.success) {
                this.state.fines = res.data || [];
                this.renderFines();
            }
        } catch (error) {
            console.error("Failed to load fines:", error);
            this.showToast("Could not fetch fines ledger", "error");
        }
    }

    renderFines() {
        const tbody = document.getElementById('fines-table-tbody');
        if (!tbody) return;

        const fines = this.state.fines;
        const totalUnpaid = fines
            .filter(f => f.status === 'UNPAID')
            .reduce((acc, f) => acc + Number(f.amount || 0), 0);

        document.getElementById('fines-total-unpaid-header').textContent = `₹${totalUnpaid.toFixed(2)}`;

        if (fines.length === 0) {
            tbody.innerHTML = '<tr><td colspan="9" class="text-center py-4">No fine records found.</td></tr>';
            return;
        }

        tbody.innerHTML = fines.map(f => {
            const isUnpaid = f.status === 'UNPAID';
            return `
                <tr>
                    <td><code>#F-${f.id}</code></td>
                    <td><code>${f.loan_code}</code></td>
                    <td>
                        <strong>${this.escapeHtml(f.member_name)}</strong>
                        <div style="font-size:0.75rem;color:var(--text-muted);">${f.member_code}</div>
                    </td>
                    <td>${this.escapeHtml(f.book_title)}</td>
                    <td><span class="badge-status overdue">${f.days_overdue} days</span></td>
                    <td><strong class="text-danger">₹${Number(f.amount || 0).toFixed(2)}</strong></td>
                    <td><span class="badge-status ${f.status.toLowerCase()}">${f.status}</span></td>
                    <td>
                        <div style="font-size:0.8rem;">${this.escapeHtml(f.notes || '-')}</div>
                        ${f.payment_date ? `<div class="text-muted" style="font-size:0.72rem;">Paid on ${f.payment_date}</div>` : ''}
                    </td>
                    <td>
                        ${isUnpaid ? (
                            (this.hasPermission('fines.pay') || this.hasPermission('fines.waive'))
                                ? `<button class="btn-sm btn-primary" onclick="app.openFineModal(${f.id})">Settle</button>`
                                : `<span class="text-muted" style="font-size:0.75rem;">View Only</span>`
                        ) : `
                            <span class="text-muted" style="font-size:0.78rem;">Settled</span>
                        `}
                    </td>
                </tr>
            `;
        }).join('');

        if (window.feather) feather.replace();
    }

    openFineModal(fineId) {
        const fine = (this.state.fines || []).find(f => f.id === fineId);
        const modal = document.getElementById('modal-fine');
        if (!modal || !fine) return;

        document.getElementById('fine-id').value = fineId;
        document.getElementById('fine-modal-amount').textContent = `₹${Number(fine.amount).toFixed(2)}`;
        document.getElementById('fine-modal-member').textContent = `Borrower: ${fine.member_name} (${fine.member_code}) - Book: ${fine.book_title}`;

        const payBtn = modal.querySelector('.btn-primary');
        const waiveBtn = modal.querySelector('.btn-outline-danger');
        if (payBtn) payBtn.style.display = this.hasPermission('fines.pay') ? '' : 'none';
        if (waiveBtn) waiveBtn.style.display = this.hasPermission('fines.waive') ? '' : 'none';

        modal.classList.add('open');
    }

    async confirmPayFine() {
        const fineId = document.getElementById('fine-id').value;
        const notes = document.getElementById('fine-payment-notes')?.value || 'Settled at desk';

        try {
            await API.payFine(fineId, notes);
            this.showToast('Fine payment recorded successfully!', 'success');
            this.closeModal('modal-fine');
            await this.filterFines();
            this.loadDashboardData(true);
        } catch (error) {
            this.showToast(error.message, 'error');
        }
    }


    async waiveFine() {
        const fineId = document.getElementById('fine-id').value;
        if (!confirm('Are you sure you want to waive this fine penalty?')) return;

        try {
            await API.waiveFine(fineId, 'Administrative desk waiver');
            this.showToast('Fine waived successfully', 'info');
            this.closeModal('modal-fine');
            await this.filterFines();
            this.loadDashboardData(true);
        } catch (error) {
            this.showToast(error.message, 'error');
        }
    }


    // =========================================================
    // 6. AUDIT LOGS CONTROLLER
    // =========================================================
    async loadAuditLogs() {
        try {
            const res = await API.getActivityLogs({ limit: 80 });
            if (res.success) {
                const logs = res.data || [];
                const timeline = document.getElementById('full-activity-timeline');
                if (timeline) {
                    if (logs.length === 0) {
                        timeline.innerHTML = '<p class="text-muted text-center py-4">No audit trail entries recorded yet.</p>';
                        return;
                    }
                    timeline.innerHTML = logs.map(l => `
                        <div class="timeline-item">
                            <div class="timeline-marker">
                                <div class="timeline-dot"></div>
                                <div class="timeline-line"></div>
                            </div>
                            <div class="timeline-content">
                                <div class="timeline-action">
                                    ${this.escapeHtml(l.action_type)}
                                    ${l.actor_username ? `<span class="text-muted" style="font-weight:500;font-size:0.75rem;margin-left:8px;">by @${this.escapeHtml(l.actor_username)} (${this.escapeHtml(l.actor_role || '')})</span>` : ''}
                                </div>
                                <div class="timeline-desc">${this.escapeHtml(l.description)}</div>
                                <div class="timeline-time">${this.formatDateTime(l.created_at)}</div>
                            </div>
                        </div>
                    `).join('');
                }
            }
        } catch (e) {
            console.error("Failed to load audit trail:", e);
            this.showToast(e.message || "Could not load audit trail", "error");
        }
    }

    // =========================================================
    // 7. USER & HIERARCHY MANAGEMENT CONTROLLER
    // =========================================================
    async loadUsers() {
        await this.filterUsers();
    }

    async filterUsers() {
        try {
            const search = document.getElementById('users-search-input')?.value.trim() || '';
            const role = document.getElementById('users-role-filter')?.value || '';
            const status = document.getElementById('users-status-filter')?.value || '';

            const res = await API.getUsers({ search, role, status });
            if (res.success) {
                this.state.users = res.data || [];
                const badge = document.getElementById('badge-total-users');
                if (badge) badge.textContent = this.state.users.length;
                this.renderUsers();
            }
        } catch (error) {
            console.error("Failed to load users:", error);
            this.showToast(error.message || "Could not fetch users", "error");
        }
    }

    renderUsers() {
        const tbody = document.getElementById('users-table-tbody');
        if (!tbody) return;

        const users = this.state.users || [];
        if (users.length === 0) {
            tbody.innerHTML = '<tr><td colspan="8" class="text-center py-4">No user accounts found matching filters.</td></tr>';
            return;
        }

        const totalKeysCount = (this.state.permissionsCatalog || []).reduce((acc, g) => acc + (g.permissions?.length || 0), 0);

        tbody.innerHTML = users.map(u => {
            const isSelf = u.id === this.state.currentUser?.id;
            const isSuper = u.role === 'SUPER_ADMIN';
            const roleClass = isSuper ? 'role-super-admin' : (u.role === 'LIBRARIAN' ? 'role-librarian' : 'role-staff');
            const effectiveCount = Object.values(u.effective_permissions || {}).filter(Boolean).length;
            const canManageTarget = !isSelf && (
                this.isSuperAdmin() ||
                (this.isLibrarian() && u.created_by === this.state.currentUser?.id && u.role !== 'SUPER_ADMIN' && this.hasPermission('users.manage_staff'))
            );

            return `
                <tr>
                    <td><code>${this.escapeHtml(u.user_code)}</code></td>
                    <td>
                        <strong>${this.escapeHtml(u.full_name)}</strong> ${isSelf ? '<span class="badge-status active" style="font-size:0.65rem;">You</span>' : ''}
                        <div style="font-size:0.76rem;color:var(--text-muted);">@${this.escapeHtml(u.username)} &bull; ${this.escapeHtml(u.email)}</div>
                    </td>
                    <td><span class="role-pill ${roleClass}">${this.escapeHtml(u.role_label || u.role)}</span></td>
                    <td>${u.creator_username ? `@${this.escapeHtml(u.creator_username)}` : '<span class="text-muted">System Root</span>'}</td>
                    <td>
                        ${isSuper
                            ? '<span class="badge-status active">Unrestricted All Modules</span>'
                            : `<span class="badge-status issued">${effectiveCount} / ${totalKeysCount} active</span>`
                        }
                    </td>
                    <td><span class="badge-status ${u.status.toLowerCase()}">${u.status}</span></td>
                    <td style="font-size:0.78rem;">${u.last_login_at ? this.formatDateTime(u.last_login_at) : '<span class="text-muted">Never</span>'}</td>
                    <td>
                        <div class="btn-group-actions">
                            ${canManageTarget && !isSuper ? `
                                <button class="btn-sm btn-outline" title="Assign Permissions" onclick="app.openPermissionsModal(${u.id})">
                                    <i data-feather="sliders"></i> Perms
                                </button>
                                <button class="btn-action-icon" title="Edit Account" onclick="app.openUserModal(${u.id})">
                                    <i data-feather="edit-2"></i>
                                </button>
                                <button class="btn-action-icon" title="Reset Password" onclick="app.openResetPasswordModal(${u.id})">
                                    <i data-feather="key"></i>
                                </button>
                                ${u.status === 'Active' ? `
                                    <button class="btn-action-icon" title="Suspend Account" onclick="app.changeUserStatus(${u.id}, 'Suspended')">
                                        <i data-feather="pause-circle"></i>
                                    </button>
                                    <button class="btn-action-icon" title="Deactivate Account" onclick="app.changeUserStatus(${u.id}, 'Inactive')">
                                        <i data-feather="slash"></i>
                                    </button>
                                ` : `
                                    <button class="btn-action-icon text-emerald" title="Activate Account" onclick="app.changeUserStatus(${u.id}, 'Active')">
                                        <i data-feather="check-circle"></i>
                                    </button>
                                `}
                                <button class="btn-action-icon text-danger" title="Delete Account" onclick="app.deleteUser(${u.id})">
                                    <i data-feather="trash-2"></i>
                                </button>
                            ` : `
                                ${this.isSuperAdmin() && isSuper && !isSelf ? `
                                    <button class="btn-action-icon" title="Reset Password" onclick="app.openResetPasswordModal(${u.id})"><i data-feather="key"></i></button>
                                ` : `<span class="text-muted" style="font-size:0.75rem;">${isSelf ? 'Self Protected' : 'Protected'}</span>`}
                            `}
                        </div>
                    </td>
                </tr>
            `;
        }).join('');

        if (window.feather) feather.replace();
    }

    openAddLibrarianModal() {
        this.openUserModal(null, 'LIBRARIAN');
    }

    openUserModal(userId = null, preferredRole = null) {
        const modal = document.getElementById('modal-user');
        const form = document.getElementById('form-user');
        const titleEl = document.getElementById('modal-user-title');
        const roleSelect = document.getElementById('user-role-input');
        const pwGroup = document.getElementById('user-password-group');
        const pwLabel = document.getElementById('user-password-label');
        const pwInput = document.getElementById('user-password-input');
        const pwHint = document.getElementById('user-password-hint');
        const usernameInput = document.getElementById('user-username-input');
        const statusGroup = document.getElementById('user-status-group');
        const statusInput = document.getElementById('user-status-input');
        if (!modal || !form || !roleSelect) return;

        form.reset();
        document.getElementById('user-id').value = '';

        // Populate allowed role options based on actor hierarchy
        const roleOptions = [];
        if (this.isSuperAdmin()) {
            roleOptions.push('<option value="LIBRARIAN">Librarian</option>');
            roleOptions.push('<option value="STAFF">Staff / User</option>');
            roleOptions.push('<option value="SUPER_ADMIN">Super Admin</option>');
        } else if (this.isLibrarian()) {
            if (this.state.appSettings?.allow_librarian_create_staff !== false && this.hasPermission('users.create_staff')) {
                roleOptions.push('<option value="STAFF">Staff / User</option>');
            }
            if (this.state.appSettings?.allow_librarian_create_librarian && this.hasPermission('users.create_librarian')) {
                roleOptions.push('<option value="LIBRARIAN">Librarian (Delegated)</option>');
            }
        }
        roleSelect.innerHTML = roleOptions.join('');

        if (userId) {
            const user = this.state.users.find(u => u.id === userId);
            if (!user) return;
            titleEl.textContent = `Edit ${user.role_label || 'Account'}: @${user.username}`;
            document.getElementById('user-id').value = user.id;
            document.getElementById('user-fullname-input').value = user.full_name;
            usernameInput.value = user.username;
            usernameInput.disabled = true;
            document.getElementById('user-email-input').value = user.email;
            document.getElementById('user-phone-input').value = user.phone || '';
            document.getElementById('user-notes-input').value = user.notes || '';
            if (!Array.from(roleSelect.options).some(o => o.value === user.role)) {
                roleSelect.innerHTML += `<option value="${user.role}">${this.escapeHtml(user.role_label || user.role)}</option>`;
            }
            roleSelect.value = user.role;
            if (statusGroup) statusGroup.style.display = '';
            if (statusInput) statusInput.value = user.status || 'Active';
            if (pwGroup) pwGroup.style.display = '';
            if (pwLabel) pwLabel.textContent = 'New Password (optional)';
            if (pwInput) {
                pwInput.required = false;
                pwInput.value = '';
                pwInput.placeholder = 'Leave blank to keep current password';
            }
            if (pwHint) pwHint.textContent = 'Enter a new password only if you want to change it (active sessions will be reset).';
        } else {
            titleEl.textContent = this.isSuperAdmin() ? 'Add New Librarian / User' : 'Create Staff Account';
            usernameInput.disabled = false;
            if (preferredRole && Array.from(roleSelect.options).some(o => o.value === preferredRole)) {
                roleSelect.value = preferredRole;
            }
            if (statusGroup) statusGroup.style.display = '';
            if (statusInput) statusInput.value = 'Active';
            if (pwGroup) pwGroup.style.display = '';
            if (pwLabel) pwLabel.textContent = 'Password *';
            if (pwInput) {
                pwInput.required = true;
                pwInput.value = '';
                pwInput.placeholder = 'Enter login password';
            }
            if (pwHint) pwHint.textContent = 'Credentials will be used by the Librarian/User to sign in.';
        }

        modal.classList.add('open');
    }

    async handleUserSubmit(e) {
        e.preventDefault();
        const userId = document.getElementById('user-id').value;
        const passwordVal = document.getElementById('user-password-input').value;
        const payload = {
            full_name: document.getElementById('user-fullname-input').value.trim(),
            username: document.getElementById('user-username-input').value.trim(),
            email: document.getElementById('user-email-input').value.trim(),
            phone: document.getElementById('user-phone-input').value.trim() || null,
            role: document.getElementById('user-role-input').value,
            status: document.getElementById('user-status-input').value,
            notes: document.getElementById('user-notes-input').value.trim() || null,
        };

        try {
            if (userId) {
                if (passwordVal) {
                    payload.password = passwordVal;
                }
                const res = await API.updateUser(userId, payload);
                this.showToast(res.message || 'Account updated successfully!', 'success');
            } else {
                payload.password = passwordVal;
                const res = await API.createUser(payload);
                this.showToast(res.message || 'Account created successfully!', 'success');
            }
            this.closeModal('modal-user');
            await this.filterUsers();
        } catch (error) {
            this.showToast(error.message, 'error');
        }
    }


    openPermissionsModal(userId) {
        const user = this.state.users.find(u => u.id === userId);
        const modal = document.getElementById('modal-permissions');
        const matrixEl = document.getElementById('modal-perm-matrix');
        if (!user || !modal || !matrixEl) return;

        document.getElementById('perm-user-id').value = user.id;
        document.getElementById('modal-perm-title').textContent = `Permissions: ${user.full_name} (@${user.username})`;
        document.getElementById('modal-perm-subtitle').textContent = `Role: ${user.role_label || user.role} — Toggle modules and features this account may access.`;

        const staffAllowed = this.state.appSettings?.staff_allowed_permissions || {};
        const enforceCap = this.state.appSettings?.enforce_staff_permission_cap !== false;
        const assigned = user.permissions || {};

        matrixEl.innerHTML = (this.state.permissionsCatalog || []).map(group => {
            const itemsHtml = (group.permissions || []).map(p => {
                let disabled = false;
                let restrictionNote = '';

                if (user.role === 'STAFF') {
                    if (p.delegable_to_staff === false) {
                        disabled = true;
                        restrictionNote = 'Hierarchy Restricted';
                    } else if (staffAllowed[p.key] === false) {
                        disabled = true;
                        restrictionNote = 'Blocked by Super Admin';
                    } else if (this.isLibrarian() && enforceCap && !this.hasPermission(p.key)) {
                        disabled = true;
                        restrictionNote = 'Not in Your Authority';
                    }
                } else if (user.role === 'LIBRARIAN') {
                    if (p.requires_global_delegation && !this.state.appSettings?.allow_librarian_create_librarian && !this.isSuperAdmin()) {
                        disabled = true;
                        restrictionNote = 'Global Policy Off';
                    } else if (this.isLibrarian() && !this.hasPermission(p.key)) {
                        disabled = true;
                        restrictionNote = 'Not in Your Authority';
                    }
                }

                const checked = !disabled && Boolean(assigned[p.key]);
                return `
                    <label class="perm-check-item ${disabled ? 'disabled' : ''}">
                        <input type="checkbox" name="perm-key" value="${p.key}" ${checked ? 'checked' : ''} ${disabled ? 'disabled' : ''}>
                        <div class="perm-check-text">
                            <strong>
                                ${this.escapeHtml(p.label)}
                                ${restrictionNote ? `<span class="perm-restricted-tag">(${restrictionNote})</span>` : ''}
                            </strong>
                            <small>${this.escapeHtml(p.description)}</small>
                        </div>
                    </label>
                `;
            }).join('');

            return `
                <div class="perm-module-card">
                    <div class="perm-module-header">
                        ${this.renderModuleIcon(group.icon)}
                        <span>${this.escapeHtml(group.label)}</span>
                    </div>
                    <div class="perm-check-list">${itemsHtml}</div>
                </div>
            `;
        }).join('');

        modal.classList.add('open');
        if (window.feather) feather.replace();
    }

    toggleAllModalPermissions(checked) {
        document.querySelectorAll('#modal-perm-matrix input[type="checkbox"]:not(:disabled)').forEach(cb => {
            cb.checked = checked;
        });
    }

    async handlePermissionsSubmit(e) {
        e.preventDefault();
        const userId = document.getElementById('perm-user-id').value;
        const permissions = {};
        document.querySelectorAll('#modal-perm-matrix input[type="checkbox"]').forEach(cb => {
            permissions[cb.value] = Boolean(cb.checked && !cb.disabled);
        });

        try {
            const res = await API.updateUserPermissions(userId, permissions);
            this.showToast(res.message || 'Permissions updated!', 'success');
            this.closeModal('modal-permissions');
            await this.filterUsers();
        } catch (error) {
            this.showToast(error.message, 'error');
        }
    }


    async changeUserStatus(userId, newStatus) {
        const user = this.state.users.find(u => u.id === userId);
        const label = user ? `@${user.username}` : 'this user';
        if (!confirm(`Change status of ${label} to ${newStatus}?`)) return;

        try {
            const res = await API.updateUserStatus(userId, newStatus);
            this.showToast(res.message || `User marked ${newStatus}`, 'info');
            await this.filterUsers();
        } catch (error) {
            this.showToast(error.message, 'error');
        }
    }


    openResetPasswordModal(userId) {
        const user = this.state.users.find(u => u.id === userId);
        const modal = document.getElementById('modal-reset-password');
        const form = document.getElementById('form-reset-password');
        if (!user || !modal || !form) return;

        form.reset();
        document.getElementById('reset-pw-user-id').value = user.id;
        document.getElementById('reset-pw-target-name').textContent = `${user.full_name} (@${user.username})`;
        modal.classList.add('open');
    }

    async handleResetPasswordSubmit(e) {
        e.preventDefault();
        const userId = document.getElementById('reset-pw-user-id').value;
        const newPw = document.getElementById('reset-pw-input').value;
        const confirmPw = document.getElementById('reset-pw-confirm').value;
        if (newPw !== confirmPw) {
            this.showToast('Passwords do not match.', 'warning');
            return;
        }
        try {
            const res = await API.resetUserPassword(userId, newPw);
            this.showToast(res.message || 'Password reset successfully!', 'success');
            this.closeModal('modal-reset-password');
        } catch (error) {
            this.showToast(error.message, 'error');
        }
    }


    async deleteUser(userId) {
        const user = this.state.users.find(u => u.id === userId);
        const label = user ? `${user.full_name} (@${user.username})` : 'this account';
        if (!confirm(`Permanently delete ${label}? This action cannot be undone.`)) return;

        try {
            const res = await API.deleteUser(userId);
            this.showToast(res.message || 'Account deleted', 'success');
            await this.filterUsers();
        } catch (error) {
            this.showToast(error.message, 'error');
        }
    }


    // =========================================================
    // 8. SUPER ADMIN SETTINGS & SECURITY CONTROLLER
    // =========================================================
    async loadAdminSettings() {
        if (!this.isSuperAdmin()) return;
        try {
            const res = await API.getAdminSettings();
            if (!res.success) return;
            const s = res.settings || {};
            this.state.appSettings = s;

            document.getElementById('set-library-name').value = s.library_name || '';
            document.getElementById('set-loan-days').value = s.default_loan_days ?? 14;
            document.getElementById('set-fine-per-day').value = s.fine_per_day ?? 1.0;
            document.getElementById('set-max-renewals').value = s.max_renewals ?? 2;

            document.getElementById('set-allow-lib-staff').checked = Boolean(s.allow_librarian_create_staff);
            document.getElementById('set-allow-lib-lib').checked = Boolean(s.allow_librarian_create_librarian);
            document.getElementById('set-enforce-staff-cap').checked = Boolean(s.enforce_staff_permission_cap);
            document.getElementById('set-require-strong-pw').checked = Boolean(s.require_strong_password);
            document.getElementById('set-maintenance-mode').checked = Boolean(s.maintenance_mode);

            document.getElementById('set-min-pw-len').value = s.min_password_length ?? 6;
            document.getElementById('set-max-attempts').value = s.max_failed_login_attempts ?? 5;
            document.getElementById('set-lockout-mins').value = s.lockout_minutes ?? 15;
            document.getElementById('set-session-mins').value = s.session_timeout_minutes ?? 480;

            this.renderStaffAllowedPermMatrix(s.staff_allowed_permissions || {});
            await this.loadCategories();
            this.renderSettingsCategories();
            if (window.feather) feather.replace();
        } catch (error) {
            this.showToast(error.message || 'Failed to load Super Admin settings', 'error');
        }
    }

    renderStaffAllowedPermMatrix(staffAllowed) {
        const container = document.getElementById('settings-staff-perm-matrix');
        if (!container) return;

        container.innerHTML = (this.state.permissionsCatalog || [])
            .filter(group => (group.permissions || []).some(p => p.delegable_to_staff))
            .map(group => {
                const items = group.permissions
                    .filter(p => p.delegable_to_staff)
                    .map(p => `
                        <label class="perm-check-item">
                            <input type="checkbox" name="staff-allowed-key" value="${p.key}" ${staffAllowed[p.key] ? 'checked' : ''}>
                            <div class="perm-check-text">
                                <strong>${this.escapeHtml(p.label)}</strong>
                                <small>${this.escapeHtml(p.description)}</small>
                            </div>
                        </label>
                    `).join('');
                return `
                    <div class="perm-module-card">
                        <div class="perm-module-header">
                            ${this.renderModuleIcon(group.icon)}
                            <span>${this.escapeHtml(group.label)}</span>
                        </div>
                        <div class="perm-check-list">${items}</div>
                    </div>
                `;
            }).join('');
    }

    async handleSaveAdminSettings(e) {
        e.preventDefault();
        const staffAllowed = {};
        document.querySelectorAll('#settings-staff-perm-matrix input[name="staff-allowed-key"]').forEach(cb => {
            staffAllowed[cb.value] = Boolean(cb.checked);
        });

        const payload = {
            library_name: document.getElementById('set-library-name').value.trim(),
            default_loan_days: parseInt(document.getElementById('set-loan-days').value, 10),
            fine_per_day: parseFloat(document.getElementById('set-fine-per-day').value),
            max_renewals: parseInt(document.getElementById('set-max-renewals').value, 10),
            allow_librarian_create_staff: document.getElementById('set-allow-lib-staff').checked,
            allow_librarian_create_librarian: document.getElementById('set-allow-lib-lib').checked,
            enforce_staff_permission_cap: document.getElementById('set-enforce-staff-cap').checked,
            require_strong_password: document.getElementById('set-require-strong-pw').checked,
            maintenance_mode: document.getElementById('set-maintenance-mode').checked,
            min_password_length: parseInt(document.getElementById('set-min-pw-len').value, 10),
            max_failed_login_attempts: parseInt(document.getElementById('set-max-attempts').value, 10),
            lockout_minutes: parseInt(document.getElementById('set-lockout-mins').value, 10),
            session_timeout_minutes: parseInt(document.getElementById('set-session-mins').value, 10),
            staff_allowed_permissions: staffAllowed,
        };

        try {
            const res = await API.updateAdminSettings(payload);
            this.state.appSettings = res.settings || payload;
            this.showToast(res.message || 'Settings saved!', 'success');
        } catch (error) {
            this.showToast(error.message, 'error');
        }
    }


    renderSettingsCategories() {
        const container = document.getElementById('settings-categories-list');
        if (!container) return;

        const categories = this.state.categories || [];
        if (categories.length === 0) {
            container.innerHTML = '<div class="text-muted">No book categories configured yet.</div>';
            return;
        }

        container.innerHTML = categories.map(c => `
            <div class="category-admin-item">
                <div class="category-admin-meta">
                    <span class="category-color-dot" style="background:${this.escapeHtml(c.color || '#6366f1')};"></span>
                    <div class="category-admin-text">
                        <strong title="${this.escapeHtml(c.name)}">${this.escapeHtml(c.name)}</strong>
                        ${c.description ? `<small title="${this.escapeHtml(c.description)}">${this.escapeHtml(c.description)}</small>` : ''}
                    </div>
                </div>
                <span class="category-count-pill">${Number(c.book_count || 0)} books</span>
            </div>
        `).join('');
    }

    async handleCreateCategory(e) {
        e.preventDefault();
        if (!this.isSuperAdmin()) {
            this.showToast('Only Super Admin can create book categories.', 'error');
            return;
        }

        const nameInput = document.getElementById('cat-name-input');
        const colorInput = document.getElementById('cat-color-input');
        const descInput = document.getElementById('cat-desc-input');

        const name = nameInput?.value.trim() || '';
        const color = colorInput?.value || '#6366f1';
        const description = descInput?.value.trim() || '';

        if (!name) {
            this.showToast('Category name is required.', 'warning');
            return;
        }

        try {
            const res = await API.createCategory({ name, color, description });
            document.getElementById('form-create-category')?.reset();
            if (colorInput) colorInput.value = '#6366f1';
            this.showToast(res.message || 'Category created successfully!', 'success');
            await this.loadCategories();
            this.renderSettingsCategories();
        } catch (error) {
            this.showToast(error.message || 'Failed to create category', 'error');
        }
    }

    // =========================================================
    // 9. CHANGE OWN PASSWORD
    // =========================================================
    openOwnPasswordModal() {
        const modal = document.getElementById('modal-change-own-password');
        const form = document.getElementById('form-own-password');
        if (!modal || !form) return;
        form.reset();
        modal.classList.add('open');
    }

    async handleOwnPasswordSubmit(e) {
        e.preventDefault();
        const current_password = document.getElementById('own-pw-current').value;
        const new_password = document.getElementById('own-pw-new').value;
        const confirm_password = document.getElementById('own-pw-confirm').value;

        if (new_password !== confirm_password) {
            this.showToast('New passwords do not match.', 'warning');
            return;
        }

        try {
            const res = await API.changeOwnPassword({ current_password, new_password });
            this.showToast(res.message || 'Password updated!', 'success');
            this.closeModal('modal-change-own-password');
        } catch (error) {
            this.showToast(error.message, 'error');
        }
    }


    // =========================================================
    // MODALS & NOTIFICATIONS HELPERS
    // =========================================================
    closeModal(modalId) {
        document.getElementById(modalId)?.classList.remove('open');
    }

    closeAllModals() {
        document.querySelectorAll('.modal-backdrop').forEach(m => m.classList.remove('open'));
    }

    showToast(message, type = 'info') {
        const container = document.getElementById('toast-container');
        if (!container) return;

        const toast = document.createElement('div');
        toast.className = `toast toast-${type}`;

        const icons = {
            'success': 'check-circle',
            'error': 'alert-triangle',
            'warning': 'alert-circle',
            'info': 'info'
        };

        toast.innerHTML = `
            <div class="toast-icon"><i data-feather="${icons[type] || 'info'}"></i></div>
            <div class="toast-message">${this.escapeHtml(message)}</div>
            <button class="toast-close" onclick="this.parentElement.remove()">&times;</button>
        `;

        container.appendChild(toast);
        if (window.feather) feather.replace();

        setTimeout(() => {
            toast.style.opacity = '0';
            toast.style.transform = 'translateX(100%)';
            toast.style.transition = 'all 0.3s ease';
            setTimeout(() => toast.remove(), 300);
        }, 4000);
    }

    renderModuleIcon(iconName) {
        if (iconName === 'indian-rupee' || iconName === 'dollar-sign') {
            return '<svg class="feather feather-rupee" xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3h12"/><path d="M6 8h12"/><path d="M6 13l8.5 8"/><path d="M6 13h3"/><path d="M9 13c6.667 0 6.667-10 0-10"/></svg>';
        }
        return `<i data-feather="${iconName || 'shield'}"></i>`;
    }

    escapeHtml(str) {
        if (!str) return '';
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;');
    }

    formatDateTime(dateStr) {
        if (!dateStr) return '';
        const d = new Date(dateStr);
        return d.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }) + ' at ' +
            d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
}

// Global App Instance Initialization
window.app = new LibraryApp();
document.addEventListener('DOMContentLoaded', () => {
    window.app.init();
});
