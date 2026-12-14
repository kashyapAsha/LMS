/**
 * IRIEEN_LMS - Public View-Only Book Catalog Controller
 * Accessible without login; hides shelf location and write actions.
 */

(function () {
    'use strict';

    const state = {
        viewMode: 'grid',
        categories: [],
        books: [],
        selectedCategory: '',
        page: 1,
        perPage: 40,
        pagination: { page: 1, per_page: 40, total: 0, total_pages: 1 },
        debounceTimer: null,
    };

    function escapeHtml(str) {
        if (!str) return '';
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;');
    }

    async function fetchJson(url) {
        const res = await fetch(url, { headers: { Accept: 'application/json' } });
        const data = await res.json();
        if (!res.ok || data.success === false) {
            throw new Error(data.error || `HTTP ${res.status}`);
        }
        return data;
    }

    async function loadCategories() {
        try {
            const res = await fetchJson('/api/public/categories');
            state.categories = res.data || [];

            const filterSelect = document.getElementById('public-category-filter');
            if (filterSelect) {
                filterSelect.innerHTML = '<option value="">All Categories</option>' +
                    state.categories.map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');
            }
            renderCategoryChips();
        } catch (err) {
            console.error('Failed to load public categories:', err);
        }
    }

    function renderCategoryChips() {
        const container = document.getElementById('public-category-chips');
        if (!container) return;

        const allActive = state.selectedCategory === '' ? 'active' : '';
        container.innerHTML = `
            <button class="chip-btn ${allActive}" data-cat="">
                <i data-feather="layers"></i> All Categories
            </button>
            ${state.categories.map(c => `
                <button class="chip-btn ${String(state.selectedCategory) === String(c.id) ? 'active' : ''}" data-cat="${c.id}">
                    <span style="width:8px;height:8px;border-radius:50%;background:${escapeHtml(c.color || '#6366f1')};display:inline-block;"></span>
                    ${escapeHtml(c.name)} (${c.book_count || 0})
                </button>
            `).join('')}
        `;

        container.querySelectorAll('.chip-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                state.selectedCategory = btn.getAttribute('data-cat') || '';
                state.page = 1;
                const select = document.getElementById('public-category-filter');
                if (select) select.value = state.selectedCategory;
                renderCategoryChips();
                loadBooks();
            });
        });

        if (window.feather) feather.replace();
    }

    async function loadBooks() {
        try {
            const search = document.getElementById('public-books-search')?.value.trim() || '';
            const category_id = state.selectedCategory || document.getElementById('public-category-filter')?.value || '';
            const availability = document.getElementById('public-avail-filter')?.value || 'all';
            const sort_by = document.getElementById('public-sort-filter')?.value || 'newest';

            const query = new URLSearchParams({
                search,
                category_id,
                availability,
                sort_by,
                page: String(state.page),
                per_page: String(state.perPage),
            }).toString();
            const res = await fetchJson(`/api/public/books?${query}`);
            state.books = res.data || [];
            state.pagination = res.pagination || {
                page: state.page,
                per_page: state.perPage,
                total: state.books.length,
                total_pages: 1,
            };
            state.page = state.pagination.page || 1;
            renderBooks();
            renderPagination();
        } catch (err) {
            console.error('Failed to load public books:', err);
        }
    }

    function goToPage(page) {
        const totalPages = state.pagination?.total_pages || 1;
        const target = Math.max(1, Math.min(Number(page) || 1, totalPages));
        if (target === state.page) return;
        state.page = target;
        loadBooks();
        window.scrollTo({ top: 0, behavior: 'smooth' });
    }

    function renderPagination() {
        const bar = document.getElementById('public-books-pagination');
        if (!bar) return;

        const pagination = state.pagination || {};
        const total = Number(pagination.total || 0);
        const perPage = Number(pagination.per_page || state.perPage || 40);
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
            pageButtons += `<button type="button" class="page-btn ${p === current ? 'active' : ''}" data-page="${p}">${p}</button>`;
            prev = p;
        }

        bar.innerHTML = `
            <div class="pagination-info">Showing <strong>${start}–${end}</strong> of <strong>${total}</strong> books</div>
            <div class="pagination-controls">
                <button type="button" class="page-btn" ${current <= 1 ? 'disabled' : ''} data-page="${current - 1}">Previous</button>
                ${pageButtons}
                <button type="button" class="page-btn" ${current >= totalPages ? 'disabled' : ''} data-page="${current + 1}">Next</button>
            </div>
        `;

        bar.querySelectorAll('.page-btn[data-page]').forEach(btn => {
            btn.addEventListener('click', () => {
                if (btn.disabled) return;
                goToPage(Number(btn.getAttribute('data-page')));
            });
        });
    }

    function renderBooks() {
        const books = state.books;
        const gridView = document.getElementById('public-books-grid');
        const tbody = document.getElementById('public-books-tbody');

        if (gridView) {
            if (books.length === 0) {
                gridView.innerHTML = `
                    <div class="col-12 text-center py-5 d-flex flex-column align-items-center justify-content-center" style="min-height: 260px; width: 100%;">
                        <p class="text-muted fs-5 m-0">No books found matching your search criteria.</p>
                    </div>
                `;
            } else {
                gridView.innerHTML = books.map(b => {
                    const avail = Number(b.available_copies || 0);
                    const total = Number(b.total_copies || 0);
                    const pct = total > 0 ? (avail / total) * 100 : 0;
                    const fillClass = avail === 0 ? 'empty' : (avail === 1 ? 'low' : '');

                    return `
                        <div class="book-card">
                            <div class="book-card-header" style="background:${escapeHtml(b.cover_color || '#3b82f6')};">
                                <span class="book-cover-badge">${escapeHtml(b.category_name || 'General')}</span>
                            </div>
                            <div class="book-card-body">
                                <h4 class="book-title" title="${escapeHtml(b.title)}">${escapeHtml(b.title)}</h4>
                                <div class="book-author">by ${escapeHtml(b.author)}</div>

                                <div class="book-meta-row">
                                    <span>ISBN: <code>${escapeHtml(b.isbn)}</code></span>
                                    <span>Year: ${b.publication_year || 'N/A'}</span>
                                </div>

                                <div class="book-stock-progress">
                                    <div class="stock-label-row">
                                        <span>Stock Availability:</span>
                                        <strong>${avail} of ${total} Copies</strong>
                                    </div>
                                    <div class="stock-bar-track">
                                        <div class="stock-bar-fill ${fillClass}" style="width: ${pct}%"></div>
                                    </div>
                                </div>
                            </div>
                        </div>
                    `;
                }).join('');
            }
        }

        if (tbody) {
            if (books.length === 0) {
                tbody.innerHTML = '<tr><td colspan="6" class="text-center py-4">No books match your filters.</td></tr>';
            } else {
                tbody.innerHTML = books.map(b => `
                    <tr>
                        <td>
                            <div style="width:24px;height:32px;border-radius:3px;background:${escapeHtml(b.cover_color || '#6366f1')};"></div>
                        </td>
                        <td>
                            <strong>${escapeHtml(b.title)}</strong>
                            <div class="text-muted" style="font-size:0.75rem;">${escapeHtml(b.publisher || '')} ${b.publication_year ? `(${b.publication_year})` : ''}</div>
                        </td>
                        <td>${escapeHtml(b.author)}</td>
                        <td><span class="badge-status active">${escapeHtml(b.category_name || 'General')}</span></td>
                        <td><code>${escapeHtml(b.isbn)}</code></td>
                        <td><strong>${b.available_copies}</strong> / ${b.total_copies} Copies</td>
                    </tr>
                `).join('');
            }
        }

        if (window.feather) feather.replace();
    }

    function setViewMode(mode) {
        state.viewMode = mode;
        const gridEl = document.getElementById('public-books-grid');
        const tableEl = document.getElementById('public-books-table');
        const gridBtn = document.getElementById('public-view-grid');
        const tableBtn = document.getElementById('public-view-table');

        if (mode === 'grid') {
            gridEl?.classList.remove('d-none');
            tableEl?.classList.add('d-none');
            gridBtn?.classList.add('active');
            tableBtn?.classList.remove('active');
        } else {
            gridEl?.classList.add('d-none');
            tableEl?.classList.remove('d-none');
            gridBtn?.classList.remove('active');
            tableBtn?.classList.add('active');
        }
    }

    document.addEventListener('DOMContentLoaded', async () => {
        if (window.feather) feather.replace();

        document.getElementById('public-books-search')?.addEventListener('input', () => {
            clearTimeout(state.debounceTimer);
            state.debounceTimer = setTimeout(() => {
                state.page = 1;
                loadBooks();
            }, 220);
        });
        document.getElementById('public-category-filter')?.addEventListener('change', (e) => {
            state.selectedCategory = e.target.value;
            state.page = 1;
            renderCategoryChips();
            loadBooks();
        });
        document.getElementById('public-avail-filter')?.addEventListener('change', () => {
            state.page = 1;
            loadBooks();
        });
        document.getElementById('public-sort-filter')?.addEventListener('change', () => {
            state.page = 1;
            loadBooks();
        });

        document.getElementById('public-view-grid')?.addEventListener('click', () => setViewMode('grid'));
        document.getElementById('public-view-table')?.addEventListener('click', () => setViewMode('table'));

        await Promise.all([loadCategories(), loadBooks()]);
    });
})();
