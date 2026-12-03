import json
import re
from config import Config

# ==========================================================
# ROLE HIERARCHY CONSTANTS
# ==========================================================
ROLE_SUPER_ADMIN = 'SUPER_ADMIN'
ROLE_LIBRARIAN = 'LIBRARIAN'
ROLE_STAFF = 'STAFF'

VALID_ROLES = (ROLE_SUPER_ADMIN, ROLE_LIBRARIAN, ROLE_STAFF)

ROLE_LABELS = {
    ROLE_SUPER_ADMIN: 'Super Admin',
    ROLE_LIBRARIAN: 'Librarian',
    ROLE_STAFF: 'Staff / User',
}

ROLE_LEVELS = {
    ROLE_STAFF: 1,
    ROLE_LIBRARIAN: 2,
    ROLE_SUPER_ADMIN: 3,
}

VALID_USER_STATUSES = ('Active', 'Inactive', 'Suspended')

# ==========================================================
# CANONICAL PERMISSION CATALOG
# ==========================================================
PERMISSION_MODULES = [
    {
        'module': 'dashboard',
        'label': 'Dashboard & Analytics',
        'icon': 'grid',
        'permissions': [
            {
                'key': 'dashboard.view',
                'label': 'View Dashboard & Charts',
                'description': 'Access real-time library metrics, overdue alerts, and analytics charts.',
                'delegable_to_staff': True,
            },
        ],
    },
    {
        'module': 'books',
        'label': 'Books Catalog',
        'icon': 'book',
        'permissions': [
            {
                'key': 'books.view',
                'label': 'View Books Catalog',
                'description': 'Browse books, categories, shelf locations, and borrowing history.',
                'delegable_to_staff': True,
            },
            {
                'key': 'books.create',
                'label': 'Add Books & Categories',
                'description': 'Register new book titles and create catalog categories.',
                'delegable_to_staff': True,
            },
            {
                'key': 'books.edit',
                'label': 'Edit Books & Inventory',
                'description': 'Update book metadata, copies, and shelf locations.',
                'delegable_to_staff': True,
            },
            {
                'key': 'books.delete',
                'label': 'Delete Books',
                'description': 'Remove books without active loans from the catalog.',
                'delegable_to_staff': True,
            },
        ],
    },
    {
        'module': 'members',
        'label': 'Members Directory',
        'icon': 'users',
        'permissions': [
            {
                'key': 'members.view',
                'label': 'View Members Directory',
                'description': 'View registered library patrons and borrowing profiles.',
                'delegable_to_staff': True,
            },
            {
                'key': 'members.create',
                'label': 'Register Members',
                'description': 'Create new patron accounts and assign membership tiers.',
                'delegable_to_staff': True,
            },
            {
                'key': 'members.edit',
                'label': 'Edit Member Profiles',
                'description': 'Modify patron details, limits, and active/suspended status.',
                'delegable_to_staff': True,
            },
            {
                'key': 'members.delete',
                'label': 'Delete Members',
                'description': 'Permanently delete patron records without active loans.',
                'delegable_to_staff': True,
            },
        ],
    },
    {
        'module': 'circulation',
        'label': 'Circulation (Issue & Return)',
        'icon': 'repeat',
        'permissions': [
            {
                'key': 'circulation.view',
                'label': 'View Circulation Desk',
                'description': 'View active, overdue, and returned loan transactions.',
                'delegable_to_staff': True,
            },
            {
                'key': 'circulation.issue',
                'label': 'Issue Books',
                'description': 'Checkout available books to eligible active members.',
                'delegable_to_staff': True,
            },
            {
                'key': 'circulation.return',
                'label': 'Return Books',
                'description': 'Process book returns and assess overdue fines.',
                'delegable_to_staff': True,
            },
            {
                'key': 'circulation.renew',
                'label': 'Renew Loans',
                'description': 'Extend due dates for active non-overdue loans.',
                'delegable_to_staff': True,
            },
        ],
    },
    {
        'module': 'fines',
        'label': 'Fines & Dues',
        'icon': 'indian-rupee',
        'permissions': [
            {
                'key': 'fines.view',
                'label': 'View Fines Ledger',
                'description': 'Inspect unpaid, paid, and waived overdue penalties.',
                'delegable_to_staff': True,
            },
            {
                'key': 'fines.pay',
                'label': 'Collect Fine Payments',
                'description': 'Record fine settlements at the reception desk.',
                'delegable_to_staff': True,
            },
            {
                'key': 'fines.waive',
                'label': 'Waive Fines',
                'description': 'Administratively waive unpaid fine balances.',
                'delegable_to_staff': True,
            },
        ],
    },
    {
        'module': 'reports',
        'label': 'Reports & Exports',
        'icon': 'bar-chart-2',
        'permissions': [
            {
                'key': 'reports.view',
                'label': 'View Reports Module',
                'description': 'Access the Reports & Exports tab.',
                'delegable_to_staff': True,
            },
            {
                'key': 'reports.export',
                'label': 'Download CSV Exports',
                'description': 'Export books, members, loans, and fines spreadsheets.',
                'delegable_to_staff': True,
            },
        ],
    },
    {
        'module': 'activity',
        'label': 'Audit Logs',
        'icon': 'activity',
        'permissions': [
            {
                'key': 'activity.view',
                'label': 'View Audit Trail Logs',
                'description': 'Inspect chronological system activity and administrative logs.',
                'delegable_to_staff': True,
            },
        ],
    },
    {
        'module': 'users',
        'label': 'Staff & User Management',
        'icon': 'shield',
        'permissions': [
            {
                'key': 'users.view_staff',
                'label': 'View Created Staff Accounts',
                'description': 'View staff/user accounts created under this Librarian.',
                'delegable_to_staff': False,
            },
            {
                'key': 'users.create_staff',
                'label': 'Create Staff Accounts',
                'description': 'Register new staff/user accounts under this Librarian.',
                'delegable_to_staff': False,
            },
            {
                'key': 'users.manage_staff',
                'label': 'Manage Staff Accounts & Permissions',
                'description': 'Activate, suspend, delete, reset passwords, and delegate permissions to created staff.',
                'delegable_to_staff': False,
            },
            {
                'key': 'users.create_librarian',
                'label': 'Create / Promote Librarian Accounts',
                'description': 'Explicit Super Admin delegation allowing creation/promotion of Librarian accounts (requires global policy enabled).',
                'delegable_to_staff': False,
                'requires_global_delegation': True,
            },
        ],
    },
]

ALL_PERMISSIONS_META = {
    perm['key']: perm
    for group in PERMISSION_MODULES
    for perm in group['permissions']
}

ALL_PERMISSION_KEYS = list(ALL_PERMISSIONS_META.keys())

STAFF_DELEGABLE_KEYS = [
    key for key, meta in ALL_PERMISSIONS_META.items() if meta.get('delegable_to_staff')
]

DEFAULT_LIBRARIAN_PERMISSIONS = {
    key: (key != 'users.create_librarian')
    for key in ALL_PERMISSION_KEYS
}

DEFAULT_STAFF_ALLOWED_PERMISSIONS = {
    'dashboard.view': True,
    'books.view': True,
    'books.create': True,
    'books.edit': True,
    'books.delete': False,
    'members.view': True,
    'members.create': True,
    'members.edit': True,
    'members.delete': False,
    'circulation.view': True,
    'circulation.issue': True,
    'circulation.return': True,
    'circulation.renew': True,
    'fines.view': True,
    'fines.pay': True,
    'fines.waive': False,
    'reports.view': True,
    'reports.export': True,
    'activity.view': False,
}

DEFAULT_STAFF_PERMISSIONS = {
    'dashboard.view': True,
    'books.view': True,
    'books.create': False,
    'books.edit': False,
    'books.delete': False,
    'members.view': True,
    'members.create': False,
    'members.edit': False,
    'members.delete': False,
    'circulation.view': True,
    'circulation.issue': True,
    'circulation.return': True,
    'circulation.renew': False,
    'fines.view': True,
    'fines.pay': True,
    'fines.waive': False,
    'reports.view': False,
    'reports.export': False,
    'activity.view': False,
}

DEFAULT_APP_SETTINGS = {
    'library_name': 'IRIEEN Central Library',
    'default_loan_days': Config.DEFAULT_LOAN_DAYS,
    'fine_per_day': Config.FINE_PER_DAY,
    'max_renewals': Config.MAX_RENEWALS,
    'allow_librarian_create_staff': True,
    'allow_librarian_create_librarian': False,
    'enforce_staff_permission_cap': True,
    'staff_allowed_permissions': dict(DEFAULT_STAFF_ALLOWED_PERMISSIONS),
    'min_password_length': 6,
    'require_strong_password': False,
    'max_failed_login_attempts': 5,
    'lockout_minutes': 15,
    'session_timeout_minutes': 480,
    'maintenance_mode': False,
}


def parse_permissions(raw_permissions, default_template=None):
    """Normalize stored JSON/dict permissions into a clean {key: bool} dictionary."""
    base = {key: False for key in ALL_PERMISSION_KEYS}
    if default_template:
        for k, v in default_template.items():
            if k in base:
                base[k] = bool(v)

    if not raw_permissions:
        return base

    parsed = raw_permissions
    if isinstance(raw_permissions, str):
        try:
            parsed = json.loads(raw_permissions)
        except (ValueError, TypeError):
            return base

    if isinstance(parsed, list):
        for k in parsed:
            if k in base:
                base[k] = True
    elif isinstance(parsed, dict):
        for k, v in parsed.items():
            if k in base:
                base[k] = bool(v)

    return base


def normalize_staff_allowed_permissions(raw_value):
    """Normalize Super Admin's staff permission structure template."""
    base = dict(DEFAULT_STAFF_ALLOWED_PERMISSIONS)
    if not raw_value:
        return base

    parsed = raw_value
    if isinstance(raw_value, str):
        try:
            parsed = json.loads(raw_value)
        except (ValueError, TypeError):
            return base

    if isinstance(parsed, dict):
        for k in STAFF_DELEGABLE_KEYS:
            if k in parsed:
                base[k] = bool(parsed[k])
    elif isinstance(parsed, list):
        for k in STAFF_DELEGABLE_KEYS:
            base[k] = k in parsed
    return base


def compute_effective_permissions(user, creator_user=None, settings=None):
    """
    Compute effective runtime permissions for a user strictly obeying hierarchy:
    - SUPER_ADMIN: unrestricted access to every permission.
    - LIBRARIAN: assigned permissions, with global security gates applied.
    - STAFF: intersection of (Staff's own permissions) AND
      (Super Admin's staff permission structure) AND
      (Creator Librarian's effective permissions, if created by a Librarian).
    """
    if not user or user.get('status') != 'Active':
        return {key: False for key in ALL_PERMISSION_KEYS}

    role = user.get('role')
    settings = settings or DEFAULT_APP_SETTINGS

    if role == ROLE_SUPER_ADMIN:
        return {key: True for key in ALL_PERMISSION_KEYS}

    assigned = parse_permissions(user.get('permissions'))

    if role == ROLE_LIBRARIAN:
        if not settings.get('allow_librarian_create_staff', True):
            assigned['users.create_staff'] = False
            assigned['users.manage_staff'] = False
        if not settings.get('allow_librarian_create_librarian', False):
            assigned['users.create_librarian'] = False
        return assigned

    if role == ROLE_STAFF:
        staff_allowed = normalize_staff_allowed_permissions(
            settings.get('staff_allowed_permissions')
        )
        creator_perms = None
        if creator_user and creator_user.get('role') == ROLE_LIBRARIAN:
            creator_perms = parse_permissions(creator_user.get('permissions'))

        enforce_cap = bool(settings.get('enforce_staff_permission_cap', True))
        effective = {}
        for key in ALL_PERMISSION_KEYS:
            if key not in STAFF_DELEGABLE_KEYS:
                effective[key] = False
                continue
            allowed = bool(assigned.get(key, False)) and bool(staff_allowed.get(key, False))
            if enforce_cap and creator_perms is not None:
                allowed = allowed and bool(creator_perms.get(key, False))
            effective[key] = allowed
        return effective

    return {key: False for key in ALL_PERMISSION_KEYS}


def sanitize_user_for_response(user, creator_user=None, settings=None):
    """Strip sensitive fields (password_hash) and attach role/permission metadata."""
    if not user:
        return None
    effective = compute_effective_permissions(user, creator_user=creator_user, settings=settings)
    assigned = parse_permissions(user.get('permissions'))
    return {
        'id': user['id'],
        'user_code': user['user_code'],
        'username': user['username'],
        'full_name': user['full_name'],
        'email': user['email'],
        'phone': user.get('phone') or '',
        'role': user['role'],
        'role_label': ROLE_LABELS.get(user['role'], user['role']),
        'status': user['status'],
        'created_by': user.get('created_by'),
        'creator_username': user.get('creator_username') or (creator_user.get('username') if creator_user else None),
        'creator_name': user.get('creator_name') or (creator_user.get('full_name') if creator_user else None),
        'permissions': assigned,
        'effective_permissions': effective,
        'last_login_at': user['last_login_at'].isoformat() if hasattr(user.get('last_login_at'), 'isoformat') else user.get('last_login_at'),
        'created_at': user['created_at'].isoformat() if hasattr(user.get('created_at'), 'isoformat') else user.get('created_at'),
        'notes': user.get('notes') or '',
    }


def validate_password_strength(password, settings=None):
    """Validate password against Super Admin security settings."""
    settings = settings or DEFAULT_APP_SETTINGS
    min_len = max(4, int(settings.get('min_password_length', 6)))
    if not password or len(password) < min_len:
        return False, f'Password must be at least {min_len} characters long.'

    if settings.get('require_strong_password', False):
        has_upper = bool(re.search(r'[A-Z]', password))
        has_lower = bool(re.search(r'[a-z]', password))
        has_digit = bool(re.search(r'\d', password))
        if not (has_upper and has_lower and has_digit):
            return False, 'Strong password policy requires uppercase, lowercase, and numeric characters.'

    return True, None
