import json
import time
from datetime import datetime, timedelta
from flask import Blueprint, g, jsonify, request, session
from werkzeug.security import check_password_hash, generate_password_hash

from auth_guard import (
    authorize_user_target,
    get_sanitized_current_user,
    require_auth,
    require_permission,
    require_super_admin,
)
from database import (
    execute_db,
    get_app_settings,
    insert_db,
    log_activity,
    query_db,
    save_app_settings,
)
from rbac import (
    ALL_PERMISSION_KEYS,
    DEFAULT_LIBRARIAN_PERMISSIONS,
    DEFAULT_STAFF_PERMISSIONS,
    PERMISSION_MODULES,
    ROLE_LABELS,
    ROLE_LIBRARIAN,
    ROLE_STAFF,
    ROLE_SUPER_ADMIN,
    STAFF_DELEGABLE_KEYS,
    VALID_ROLES,
    VALID_USER_STATUSES,
    compute_effective_permissions,
    normalize_staff_allowed_permissions,
    parse_permissions,
    sanitize_user_for_response,
    validate_password_strength,
)

admin_bp = Blueprint('admin_bp', __name__)


def _filter_and_validate_permissions_payload(actor, actor_perms, target_role, raw_perms, settings, use_defaults=True):
    """
    Validate and build permissions JSON for a target role based on actor's authority.
    Raises ValueError on privilege escalation attempts.
    """
    if target_role == ROLE_SUPER_ADMIN:
        return {k: True for k in ALL_PERMISSION_KEYS}

    if raw_perms is None:
        if target_role == ROLE_LIBRARIAN:
            base = dict(DEFAULT_LIBRARIAN_PERMISSIONS)
            if actor['role'] == ROLE_LIBRARIAN:
                # A delegated librarian cannot create a peer with more permissions than themselves
                base = {k: bool(base.get(k) and actor_perms.get(k)) for k in ALL_PERMISSION_KEYS}
            return base
        else:
            staff_allowed = normalize_staff_allowed_permissions(settings.get('staff_allowed_permissions'))
            base = dict(DEFAULT_STAFF_PERMISSIONS)
            for k in ALL_PERMISSION_KEYS:
                if k not in STAFF_DELEGABLE_KEYS:
                    base[k] = False
                else:
                    allowed = bool(base.get(k)) and bool(staff_allowed.get(k))
                    if actor['role'] == ROLE_LIBRARIAN and settings.get('enforce_staff_permission_cap', True):
                        allowed = allowed and bool(actor_perms.get(k))
                    base[k] = allowed
            return base

    requested = parse_permissions(raw_perms)

    if target_role == ROLE_STAFF:
        staff_allowed = normalize_staff_allowed_permissions(settings.get('staff_allowed_permissions'))
        for k, val in requested.items():
            if not val:
                continue
            if k not in STAFF_DELEGABLE_KEYS:
                raise ValueError(f'Permission "{k}" cannot be assigned to Staff accounts.')
            if not staff_allowed.get(k, False):
                raise ValueError(f'Permission "{k}" is restricted for Staff accounts by Super Admin security policy.')
            if actor['role'] == ROLE_LIBRARIAN and settings.get('enforce_staff_permission_cap', True):
                if not actor_perms.get(k, False):
                    raise ValueError(f'You cannot delegate permission "{k}" because you do not hold it yourself.')
        return {k: bool(requested.get(k) and k in STAFF_DELEGABLE_KEYS) for k in ALL_PERMISSION_KEYS}

    # target_role == ROLE_LIBRARIAN
    if actor['role'] == ROLE_LIBRARIAN:
        for k, val in requested.items():
            if val and not actor_perms.get(k, False):
                raise ValueError(f'You cannot grant permission "{k}" because you do not hold it yourself.')
    return requested


def _safe_client_settings(settings, role):
    """Return full settings for Super Admin, or safe operational subset for Librarian/Staff."""
    if role == ROLE_SUPER_ADMIN:
        return settings
    return {
        'library_name': settings.get('library_name'),
        'default_loan_days': settings.get('default_loan_days'),
        'fine_per_day': settings.get('fine_per_day'),
        'max_renewals': settings.get('max_renewals'),
        'allow_librarian_create_staff': settings.get('allow_librarian_create_staff'),
        'allow_librarian_create_librarian': settings.get('allow_librarian_create_librarian'),
        'enforce_staff_permission_cap': settings.get('enforce_staff_permission_cap'),
        'staff_allowed_permissions': settings.get('staff_allowed_permissions'),
        'min_password_length': settings.get('min_password_length'),
        'require_strong_password': settings.get('require_strong_password'),
    }


def _generate_user_code(role):
    prefix = 'SA' if role == ROLE_SUPER_ADMIN else ('LIB' if role == ROLE_LIBRARIAN else 'STF')
    row = query_db("SELECT COALESCE(MAX(id), 0) + 1 AS next_seq FROM users", one=True)
    seq = row['next_seq'] if row else 1
    return f"{prefix}-{seq:03d}"


# =============================================================
# AUTHENTICATION ENDPOINTS
# =============================================================
@admin_bp.route('/api/auth/public-config', methods=['GET'])
def auth_public_config():
    settings = get_app_settings()
    return jsonify({
        'success': True,
        'library_name': settings.get('library_name', 'IRIEEN Central Library'),
        'maintenance_mode': bool(settings.get('maintenance_mode', False)),
    })


@admin_bp.route('/api/auth/login', methods=['POST'])
def api_login():
    try:
        data = request.get_json() or {}
        username = str(data.get('username', '')).strip()
        password = str(data.get('password', ''))
        remember_me = bool(data.get('remember_me', True))

        if not username or not password:
            return jsonify({'success': False, 'error': 'Username and password are required.'}), 400

        settings = get_app_settings()
        user = query_db("""
            SELECT u.*, c.username AS creator_username, c.full_name AS creator_name, c.role AS creator_role
            FROM users u
            LEFT JOIN users c ON u.created_by = c.id
            WHERE u.username = %s
        """, (username,), one=True)

        if not user:
            return jsonify({'success': False, 'error': 'Invalid username or password.'}), 401

        # Check temporary account lockout
        now = datetime.now()
        if user.get('locked_until') and user['locked_until'] > now:
            remaining_mins = max(1, int((user['locked_until'] - now).total_seconds() // 60) + 1)
            return jsonify({
                'success': False,
                'error': f'Account temporarily locked due to repeated failed attempts. Try again in {remaining_mins} minute(s).'
            }), 423

        if not check_password_hash(user['password_hash'], password):
            attempts = int(user.get('failed_login_attempts') or 0) + 1
            max_attempts = int(settings.get('max_failed_login_attempts', 5))
            lockout_mins = int(settings.get('lockout_minutes', 15))
            locked_until = None
            if attempts >= max_attempts:
                locked_until = now + timedelta(minutes=lockout_mins)
                attempts = 0
            execute_db(
                "UPDATE users SET failed_login_attempts = %s, locked_until = %s WHERE id = %s",
                (attempts, locked_until, user['id'])
            )
            log_activity('LOGIN_FAILED', f"Failed login attempt for username '{username}'", 'AUTH', user['id'], actor_user=user)
            return jsonify({'success': False, 'error': 'Invalid username or password.'}), 401

        if user['status'] != 'Active':
            return jsonify({
                'success': False,
                'error': f"Your account is currently {user['status']}. Please contact an administrator."
            }), 403

        if settings.get('maintenance_mode', False) and user['role'] != ROLE_SUPER_ADMIN:
            return jsonify({
                'success': False,
                'error': 'System is in Maintenance Mode. Only Super Admin sign-in is currently allowed.'
            }), 403

        # Successful authentication
        execute_db(
            "UPDATE users SET failed_login_attempts = 0, locked_until = NULL, last_login_at = NOW() WHERE id = %s",
            (user['id'],)
        )

        creator_user = None
        if user.get('created_by'):
            creator_user = query_db(
                "SELECT id, username, full_name, role, status, permissions FROM users WHERE id = %s",
                (user['created_by'],),
                one=True
            )

        session.clear()
        session.permanent = remember_me
        session['user_id'] = user['id']
        session['session_version'] = int(user.get('session_version', 1))
        session['last_active_ts'] = time.time()

        log_activity(
            'USER_LOGIN',
            f"{ROLE_LABELS.get(user['role'], user['role'])} '{user['username']}' signed in",
            'AUTH',
            user['id'],
            actor_user=user
        )

        sanitized = sanitize_user_for_response(user, creator_user=creator_user, settings=settings)
        return jsonify({
            'success': True,
            'message': 'Authentication successful',
            'user': sanitized,
            'permissions_catalog': PERMISSION_MODULES,
            'settings': _safe_client_settings(settings, user['role']),
        })
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500


@admin_bp.route('/api/auth/logout', methods=['POST'])
def api_logout():
    try:
        user_id = session.get('user_id')
        if user_id:
            user = query_db("SELECT id, username, role FROM users WHERE id = %s", (user_id,), one=True)
            if user:
                log_activity('USER_LOGOUT', f"User '{user['username']}' signed out", 'AUTH', user['id'], actor_user=user)
        session.clear()
        return jsonify({'success': True, 'message': 'Logged out successfully'})
    except Exception as e:
        session.clear()
        return jsonify({'success': True, 'message': 'Logged out'})


@admin_bp.route('/api/auth/me', methods=['GET'])
@require_auth
def api_me():
    return jsonify({
        'success': True,
        'user': get_sanitized_current_user(),
        'permissions_catalog': PERMISSION_MODULES,
        'settings': _safe_client_settings(g.app_settings, g.current_user['role']),
    })


@admin_bp.route('/api/sidebar-counts', methods=['GET'])
@require_auth
def api_sidebar_counts():
    """Return sidebar badge counts in a single SQL query filtered to permitted modules."""
    try:
        perms = g.effective_permissions
        is_sa = g.current_user['role'] == ROLE_SUPER_ADMIN
        select_parts = []
        if is_sa or perms.get('books.view'):
            select_parts.append("(SELECT COUNT(*) FROM books) AS books")
        if is_sa or perms.get('members.view'):
            select_parts.append("(SELECT COUNT(*) FROM members) AS members")
        if is_sa or perms.get('circulation.view'):
            select_parts.append("(SELECT COUNT(*) FROM loans WHERE status IN ('ISSUED', 'OVERDUE')) AS active_loans")
        if is_sa or perms.get('fines.view'):
            select_parts.append("(SELECT COALESCE(SUM(CASE WHEN status = 'UNPAID' THEN amount ELSE 0 END), 0) FROM fines) AS unpaid_fines")

        counts = {}
        if select_parts:
            row = query_db(f"SELECT {', '.join(select_parts)}", one=True) or {}
            if 'books' in row:
                counts['books'] = int(row['books'])
            if 'members' in row:
                counts['members'] = int(row['members'])
            if 'active_loans' in row:
                counts['active_loans'] = int(row['active_loans'])
            if 'unpaid_fines' in row:
                counts['unpaid_fines'] = float(row['unpaid_fines'])
        return jsonify({'success': True, 'counts': counts})
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500


@admin_bp.route('/api/auth/change-password', methods=['POST'])
@require_auth
def api_change_own_password():
    try:
        data = request.get_json() or {}
        current_pw = str(data.get('current_password', ''))
        new_pw = str(data.get('new_password', ''))

        if not check_password_hash(g.current_user['password_hash'], current_pw):
            return jsonify({'success': False, 'error': 'Current password is incorrect.'}), 400

        ok, err_msg = validate_password_strength(new_pw, g.app_settings)
        if not ok:
            return jsonify({'success': False, 'error': err_msg}), 400

        new_ver = int(g.current_user.get('session_version', 1)) + 1
        execute_db(
            "UPDATE users SET password_hash = %s, session_version = %s WHERE id = %s",
            (generate_password_hash(new_pw), new_ver, g.current_user['id'])
        )
        session['session_version'] = new_ver
        log_activity('PASSWORD_CHANGED', f"User '{g.current_user['username']}' updated their password", 'USER', g.current_user['id'])
        return jsonify({'success': True, 'message': 'Password updated successfully.'})
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500


# =============================================================
# USER & HIERARCHY MANAGEMENT ENDPOINTS
# =============================================================
@admin_bp.route('/api/users', methods=['GET'])
@require_auth
def list_users():
    try:
        actor = g.current_user
        perms = g.effective_permissions
        settings = g.app_settings

        if actor['role'] == ROLE_STAFF:
            return jsonify({'success': False, 'error': 'Staff accounts cannot view or manage system users.'}), 403

        if actor['role'] == ROLE_LIBRARIAN:
            if not (perms.get('users.view_staff') or perms.get('users.create_staff') or perms.get('users.manage_staff') or perms.get('users.create_librarian')):
                return jsonify({'success': False, 'error': 'Access denied: you do not have permission to view staff accounts.'}), 403

        role_filter = request.args.get('role', '').strip().upper()
        status_filter = request.args.get('status', '').strip()
        search = request.args.get('search', '').strip()

        query = """
            SELECT u.*, c.username AS creator_username, c.full_name AS creator_name, c.role AS creator_role
            FROM users u
            LEFT JOIN users c ON u.created_by = c.id
            WHERE 1=1
        """
        params = []

        # Strict hierarchy visibility scoping
        if actor['role'] == ROLE_LIBRARIAN:
            query += " AND u.created_by = %s AND u.role != %s"
            params.extend([actor['id'], ROLE_SUPER_ADMIN])

        if role_filter in VALID_ROLES:
            query += " AND u.role = %s"
            params.append(role_filter)

        if status_filter in VALID_USER_STATUSES:
            query += " AND u.status = %s"
            params.append(status_filter)

        if search:
            query += " AND (u.username LIKE %s OR u.full_name LIKE %s OR u.email LIKE %s OR u.user_code LIKE %s)"
            pattern = f"%{search}%"
            params.extend([pattern, pattern, pattern, pattern])

        query += " ORDER BY FIELD(u.role, 'SUPER_ADMIN', 'LIBRARIAN', 'STAFF'), u.id DESC"
        rows = query_db(query, params)

        # Map creators for effective permission calculation
        creator_ids = {r['created_by'] for r in rows if r.get('created_by')}
        creators_map = {}
        if creator_ids:
            placeholders = ','.join(['%s'] * len(creator_ids))
            creator_rows = query_db(
                f"SELECT id, username, full_name, role, status, permissions FROM users WHERE id IN ({placeholders})",
                list(creator_ids)
            )
            creators_map = {c['id']: c for c in creator_rows}

        result = [
            sanitize_user_for_response(r, creator_user=creators_map.get(r.get('created_by')), settings=settings)
            for r in rows
        ]
        return jsonify({'success': True, 'count': len(result), 'data': result})
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500


@admin_bp.route('/api/users', methods=['POST'])
@require_auth
def create_user():
    try:
        actor = g.current_user
        actor_perms = g.effective_permissions
        settings = g.app_settings
        data = request.get_json() or {}

        if actor['role'] == ROLE_STAFF:
            return jsonify({'success': False, 'error': 'Staff accounts cannot create users.'}), 403

        username = str(data.get('username', '')).strip()
        full_name = str(data.get('full_name', '')).strip()
        email = str(data.get('email', '')).strip()
        phone = str(data.get('phone', '')).strip() or None
        password = str(data.get('password', ''))
        target_role = str(data.get('role', ROLE_STAFF)).strip().upper()
        status = str(data.get('status', 'Active')).strip()
        notes = str(data.get('notes', '')).strip() or None
        raw_permissions = data.get('permissions')

        if not username or not full_name or not email or not password:
            return jsonify({'success': False, 'error': 'Username, full name, email, and password are required.'}), 400

        if target_role not in VALID_ROLES:
            return jsonify({'success': False, 'error': 'Invalid role specified.'}), 400

        if status not in VALID_USER_STATUSES:
            return jsonify({'success': False, 'error': 'Invalid status specified.'}), 400

        # Hierarchy enforcement
        if actor['role'] == ROLE_LIBRARIAN:
            if target_role == ROLE_SUPER_ADMIN:
                return jsonify({'success': False, 'error': 'Librarians cannot create Super Admin accounts.'}), 403

            if target_role == ROLE_LIBRARIAN:
                if not (settings.get('allow_librarian_create_librarian', False) and actor_perms.get('users.create_librarian', False)):
                    return jsonify({
                        'success': False,
                        'error': 'Librarians cannot create or promote another Librarian unless explicitly authorized by the Super Admin.'
                    }), 403

            if target_role == ROLE_STAFF:
                if not settings.get('allow_librarian_create_staff', True):
                    return jsonify({
                        'success': False,
                        'error': 'Staff account creation by Librarians is currently disabled by Super Admin policy.'
                    }), 403
                if not actor_perms.get('users.create_staff', False):
                    return jsonify({
                        'success': False,
                        'error': 'Access denied: you do not have permission to create Staff accounts.'
                    }), 403

        ok, err_msg = validate_password_strength(password, settings)
        if not ok:
            return jsonify({'success': False, 'error': err_msg}), 400

        if query_db("SELECT id FROM users WHERE username = %s", (username,), one=True):
            return jsonify({'success': False, 'error': f'Username "{username}" is already taken.'}), 400

        if query_db("SELECT id FROM users WHERE email = %s", (email,), one=True):
            return jsonify({'success': False, 'error': f'Email "{email}" is already registered.'}), 400

        try:
            validated_perms = _filter_and_validate_permissions_payload(
                actor, actor_perms, target_role, raw_permissions, settings
            )
        except ValueError as ve:
            return jsonify({'success': False, 'error': str(ve)}), 403

        user_code = _generate_user_code(target_role)
        new_id = insert_db("""
            INSERT INTO users (
                user_code, username, full_name, email, phone, password_hash,
                role, status, permissions, created_by, notes
            ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
        """, (
            user_code,
            username,
            full_name,
            email,
            phone,
            generate_password_hash(password),
            target_role,
            status,
            json.dumps(validated_perms),
            actor['id'],
            notes,
        ))

        log_activity(
            'USER_CREATED',
            f"Created {ROLE_LABELS.get(target_role, target_role)} account '{username}' ({user_code})",
            'USER',
            new_id,
        )

        created = query_db("""
            SELECT u.*, c.username AS creator_username, c.full_name AS creator_name, c.role AS creator_role
            FROM users u
            LEFT JOIN users c ON u.created_by = c.id
            WHERE u.id = %s
        """, (new_id,), one=True)

        return jsonify({
            'success': True,
            'message': f'{ROLE_LABELS.get(target_role)} account "{username}" created successfully!',
            'data': sanitize_user_for_response(created, creator_user=actor, settings=settings),
        }), 201
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500


@admin_bp.route('/api/users/<int:user_id>', methods=['PUT'])
@require_auth
def update_user(user_id):
    try:
        actor = g.current_user
        actor_perms = g.effective_permissions
        settings = g.app_settings
        data = request.get_json() or {}

        target = query_db("SELECT * FROM users WHERE id = %s", (user_id,), one=True)
        allowed, err_msg = authorize_user_target(actor, actor_perms, target, settings, action='edit')
        if not allowed:
            return jsonify({'success': False, 'error': err_msg}), 403 if target else 404

        full_name = str(data.get('full_name', target['full_name'])).strip()
        email = str(data.get('email', target['email'])).strip()
        phone = str(data.get('phone', target.get('phone') or '')).strip() or None
        notes = str(data.get('notes', target.get('notes') or '')).strip() or None
        requested_role = str(data.get('role', target['role'])).strip().upper()
        requested_status = str(data.get('status', target['status'])).strip()
        new_password = data.get('password')

        if not full_name or not email:
            return jsonify({'success': False, 'error': 'Full name and email are required.'}), 400
        if requested_role not in VALID_ROLES:
            return jsonify({'success': False, 'error': 'Invalid role specified.'}), 400
        if requested_status not in VALID_USER_STATUSES:
            return jsonify({'success': False, 'error': 'Invalid status specified.'}), 400

        # Status change check
        if requested_status != target['status']:
            ok_st, st_err = authorize_user_target(actor, actor_perms, target, settings, action='status')
            if not ok_st:
                return jsonify({'success': False, 'error': st_err}), 403
            if target['role'] == ROLE_SUPER_ADMIN and requested_status != 'Active':
                sa_count = query_db("SELECT COUNT(*) AS cnt FROM users WHERE role = %s AND status = 'Active'", (ROLE_SUPER_ADMIN,), one=True)['cnt']
                if sa_count <= 1:
                    return jsonify({'success': False, 'error': 'Cannot deactivate or suspend the last active Super Admin.'}), 400

        # Role change checks
        if requested_role != target['role']:
            ok_role, role_err = authorize_user_target(actor, actor_perms, target, settings, action='edit_role')
            if not ok_role:
                return jsonify({'success': False, 'error': role_err}), 403

            if actor['role'] == ROLE_LIBRARIAN:
                if requested_role == ROLE_SUPER_ADMIN:
                    return jsonify({'success': False, 'error': 'Librarians cannot promote users to Super Admin.'}), 403
                if requested_role == ROLE_LIBRARIAN and not (settings.get('allow_librarian_create_librarian', False) and actor_perms.get('users.create_librarian', False)):
                    return jsonify({'success': False, 'error': 'Librarians cannot promote users to Librarian without explicit Super Admin authorization.'}), 403

            if target['role'] == ROLE_SUPER_ADMIN and requested_role != ROLE_SUPER_ADMIN:
                sa_count = query_db("SELECT COUNT(*) AS cnt FROM users WHERE role = %s AND status = 'Active'", (ROLE_SUPER_ADMIN,), one=True)['cnt']
                if sa_count <= 1:
                    return jsonify({'success': False, 'error': 'Cannot demote the last active Super Admin.'}), 400

        # Optional password update inside Edit User
        password_hash = target['password_hash']
        new_session_ver = int(target.get('session_version', 1))
        if new_password is not None and str(new_password) != '':
            ok_pw, pw_err = validate_password_strength(str(new_password), settings)
            if not ok_pw:
                return jsonify({'success': False, 'error': pw_err}), 400
            password_hash = generate_password_hash(str(new_password))
            new_session_ver += 1

        if requested_status != 'Active':
            new_session_ver += 1

        dup_email = query_db("SELECT id FROM users WHERE email = %s AND id != %s", (email, user_id), one=True)
        if dup_email:
            return jsonify({'success': False, 'error': f'Email "{email}" is already used by another account.'}), 400

        # If role changed, revalidate permissions safely
        updated_perms_json = target['permissions']
        if requested_role != target['role']:
            new_perms = _filter_and_validate_permissions_payload(
                actor, actor_perms, requested_role, None, settings
            )
            updated_perms_json = json.dumps(new_perms)

        execute_db("""
            UPDATE users
            SET full_name = %s, email = %s, phone = %s, role = %s, status = %s,
                password_hash = %s, session_version = %s, permissions = %s, notes = %s
            WHERE id = %s
        """, (full_name, email, phone, requested_role, requested_status,
              password_hash, new_session_ver, updated_perms_json, notes, user_id))

        log_activity('USER_UPDATED', f"Updated profile for user '{target['username']}' ({target['user_code']})", 'USER', user_id)

        updated = query_db("""
            SELECT u.*, c.username AS creator_username, c.full_name AS creator_name, c.role AS creator_role
            FROM users u
            LEFT JOIN users c ON u.created_by = c.id
            WHERE u.id = %s
        """, (user_id,), one=True)
        creator_user = query_db("SELECT * FROM users WHERE id = %s", (updated['created_by'],), one=True) if updated.get('created_by') else None
        return jsonify({
            'success': True,
            'message': 'User profile updated successfully.',
            'data': sanitize_user_for_response(updated, creator_user=creator_user, settings=settings),
        })
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500


@admin_bp.route('/api/users/<int:user_id>/permissions', methods=['PUT'])
@require_auth
def update_user_permissions(user_id):
    try:
        actor = g.current_user
        actor_perms = g.effective_permissions
        settings = g.app_settings
        data = request.get_json() or {}

        target = query_db("SELECT * FROM users WHERE id = %s", (user_id,), one=True)
        allowed, err_msg = authorize_user_target(actor, actor_perms, target, settings, action='permissions')
        if not allowed:
            return jsonify({'success': False, 'error': err_msg}), 403 if target else 404

        if target['role'] == ROLE_SUPER_ADMIN:
            return jsonify({'success': False, 'error': 'Super Admin accounts always retain unrestricted access.'}), 400

        raw_perms = data.get('permissions')
        if raw_perms is None:
            return jsonify({'success': False, 'error': 'Permissions payload is required.'}), 400

        try:
            validated_perms = _filter_and_validate_permissions_payload(
                actor, actor_perms, target['role'], raw_perms, settings, use_defaults=False
            )
        except ValueError as ve:
            return jsonify({'success': False, 'error': str(ve)}), 403

        execute_db(
            "UPDATE users SET permissions = %s WHERE id = %s",
            (json.dumps(validated_perms), user_id)
        )

        log_activity(
            'PERMISSIONS_UPDATED',
            f"Updated module/feature permissions for {ROLE_LABELS.get(target['role'])} '{target['username']}'",
            'USER',
            user_id
        )

        updated = query_db("""
            SELECT u.*, c.username AS creator_username, c.full_name AS creator_name, c.role AS creator_role
            FROM users u
            LEFT JOIN users c ON u.created_by = c.id
            WHERE u.id = %s
        """, (user_id,), one=True)
        creator_user = query_db("SELECT * FROM users WHERE id = %s", (updated['created_by'],), one=True) if updated.get('created_by') else None

        return jsonify({
            'success': True,
            'message': f"Permissions updated for '{target['username']}'.",
            'data': sanitize_user_for_response(updated, creator_user=creator_user, settings=settings),
        })
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500


@admin_bp.route('/api/users/<int:user_id>/status', methods=['PATCH'])
@require_auth
def update_user_status(user_id):
    try:
        actor = g.current_user
        actor_perms = g.effective_permissions
        settings = g.app_settings
        data = request.get_json() or {}
        new_status = str(data.get('status', '')).strip()

        if new_status not in VALID_USER_STATUSES:
            return jsonify({'success': False, 'error': 'Status must be Active, Inactive, or Suspended.'}), 400

        target = query_db("SELECT * FROM users WHERE id = %s", (user_id,), one=True)
        allowed, err_msg = authorize_user_target(actor, actor_perms, target, settings, action='status')
        if not allowed:
            return jsonify({'success': False, 'error': err_msg}), 403 if target else 404

        if target['role'] == ROLE_SUPER_ADMIN and new_status != 'Active':
            sa_count = query_db("SELECT COUNT(*) AS cnt FROM users WHERE role = %s AND status = 'Active'", (ROLE_SUPER_ADMIN,), one=True)['cnt']
            if sa_count <= 1:
                return jsonify({'success': False, 'error': 'Cannot deactivate or suspend the last active Super Admin.'}), 400

        new_session_ver = int(target.get('session_version', 1))
        if new_status != 'Active':
            new_session_ver += 1

        execute_db(
            "UPDATE users SET status = %s, session_version = %s WHERE id = %s",
            (new_status, new_session_ver, user_id)
        )

        log_activity(
            'USER_STATUS_CHANGED',
            f"Changed status of '{target['username']}' ({ROLE_LABELS.get(target['role'])}) to {new_status}",
            'USER',
            user_id
        )

        return jsonify({'success': True, 'message': f"Account '{target['username']}' is now {new_status}."})
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500


@admin_bp.route('/api/users/<int:user_id>/reset-password', methods=['POST'])
@require_auth
def reset_user_password(user_id):
    try:
        actor = g.current_user
        actor_perms = g.effective_permissions
        settings = g.app_settings
        data = request.get_json() or {}
        new_password = str(data.get('new_password', ''))

        target = query_db("SELECT * FROM users WHERE id = %s", (user_id,), one=True)
        allowed, err_msg = authorize_user_target(actor, actor_perms, target, settings, action='reset_password')
        if not allowed:
            return jsonify({'success': False, 'error': err_msg}), 403 if target else 404

        ok, err_msg = validate_password_strength(new_password, settings)
        if not ok:
            return jsonify({'success': False, 'error': err_msg}), 400

        new_session_ver = int(target.get('session_version', 1)) + 1
        execute_db("""
            UPDATE users
            SET password_hash = %s, failed_login_attempts = 0, locked_until = NULL, session_version = %s
            WHERE id = %s
        """, (generate_password_hash(new_password), new_session_ver, user_id))

        log_activity(
            'PASSWORD_RESET',
            f"Reset password for user '{target['username']}' ({ROLE_LABELS.get(target['role'])})",
            'USER',
            user_id
        )

        return jsonify({'success': True, 'message': f"Password reset successfully for '{target['username']}'."})
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500


@admin_bp.route('/api/users/<int:user_id>', methods=['DELETE'])
@require_auth
def delete_user(user_id):
    try:
        actor = g.current_user
        actor_perms = g.effective_permissions
        settings = g.app_settings

        target = query_db("SELECT * FROM users WHERE id = %s", (user_id,), one=True)
        allowed, err_msg = authorize_user_target(actor, actor_perms, target, settings, action='delete')
        if not allowed:
            return jsonify({'success': False, 'error': err_msg}), 403 if target else 404

        if target['role'] == ROLE_SUPER_ADMIN:
            sa_count = query_db("SELECT COUNT(*) AS cnt FROM users WHERE role = %s", (ROLE_SUPER_ADMIN,), one=True)['cnt']
            if sa_count <= 1:
                return jsonify({'success': False, 'error': 'Cannot delete the only Super Admin account.'}), 400

        execute_db("DELETE FROM users WHERE id = %s", (user_id,))
        log_activity(
            'USER_DELETED',
            f"Deleted {ROLE_LABELS.get(target['role'])} account '{target['username']}' ({target['user_code']})",
            'USER',
            user_id
        )

        return jsonify({'success': True, 'message': f"Account '{target['username']}' deleted successfully."})
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500


# =============================================================
# SUPER ADMIN SETTINGS & SECURITY ENDPOINTS
# =============================================================
@admin_bp.route('/api/admin/settings', methods=['GET'])
@require_super_admin
def get_admin_settings():
    try:
        settings = get_app_settings()
        role_counts = query_db("""
            SELECT role, status, COUNT(*) AS cnt
            FROM users
            GROUP BY role, status
        """)
        return jsonify({
            'success': True,
            'settings': settings,
            'permissions_catalog': PERMISSION_MODULES,
            'staff_delegable_keys': STAFF_DELEGABLE_KEYS,
            'user_summary': role_counts,
        })
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500


@admin_bp.route('/api/admin/settings', methods=['PUT'])
@require_super_admin
def update_admin_settings():
    try:
        data = request.get_json() or {}
        updates = {}

        if 'library_name' in data:
            name = str(data['library_name']).strip()
            if not name:
                return jsonify({'success': False, 'error': 'Library name cannot be empty.'}), 400
            updates['library_name'] = name

        if 'default_loan_days' in data:
            days = int(data['default_loan_days'])
            if days < 1 or days > 365:
                return jsonify({'success': False, 'error': 'Default loan days must be between 1 and 365.'}), 400
            updates['default_loan_days'] = days

        if 'fine_per_day' in data:
            rate = float(data['fine_per_day'])
            if rate < 0 or rate > 500:
                return jsonify({'success': False, 'error': 'Fine per day must be between 0 and 500.'}), 400
            updates['fine_per_day'] = rate

        if 'max_renewals' in data:
            ren = int(data['max_renewals'])
            if ren < 0 or ren > 20:
                return jsonify({'success': False, 'error': 'Max renewals must be between 0 and 20.'}), 400
            updates['max_renewals'] = ren

        for bool_key in (
            'allow_librarian_create_staff',
            'allow_librarian_create_librarian',
            'enforce_staff_permission_cap',
            'require_strong_password',
            'maintenance_mode',
        ):
            if bool_key in data:
                updates[bool_key] = bool(data[bool_key])

        if 'min_password_length' in data:
            mpl = int(data['min_password_length'])
            if mpl < 4 or mpl > 64:
                return jsonify({'success': False, 'error': 'Minimum password length must be between 4 and 64.'}), 400
            updates['min_password_length'] = mpl

        if 'max_failed_login_attempts' in data:
            mfla = int(data['max_failed_login_attempts'])
            if mfla < 1 or mfla > 50:
                return jsonify({'success': False, 'error': 'Max failed login attempts must be between 1 and 50.'}), 400
            updates['max_failed_login_attempts'] = mfla

        if 'lockout_minutes' in data:
            lm = int(data['lockout_minutes'])
            if lm < 1 or lm > 1440:
                return jsonify({'success': False, 'error': 'Lockout duration must be between 1 and 1440 minutes.'}), 400
            updates['lockout_minutes'] = lm

        if 'session_timeout_minutes' in data:
            stm = int(data['session_timeout_minutes'])
            if stm < 5 or stm > 10080:
                return jsonify({'success': False, 'error': 'Session timeout must be between 5 and 10080 minutes.'}), 400
            updates['session_timeout_minutes'] = stm

        if 'staff_allowed_permissions' in data:
            updates['staff_allowed_permissions'] = normalize_staff_allowed_permissions(data['staff_allowed_permissions'])

        save_app_settings(updates, updated_by=g.current_user['id'])
        log_activity('SETTINGS_UPDATED', 'Super Admin updated application-level settings & security permissions', 'SYSTEM', None)

        return jsonify({
            'success': True,
            'message': 'Application settings & security policies saved successfully!',
            'settings': get_app_settings(),
        })
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500


# =============================================================
# AUDIT TRAIL ENDPOINT
# =============================================================
@admin_bp.route('/api/activity', methods=['GET'])
@require_permission('activity.view')
def get_activity_logs():
    try:
        limit = min(200, max(10, int(request.args.get('limit', 80))))
        action_filter = request.args.get('action_type', '').strip()
        search = request.args.get('search', '').strip()

        query = """
            SELECT id, action_type, description, entity_type, entity_id,
                   actor_user_id, actor_username, actor_role, created_at
            FROM activity_logs
            WHERE 1=1
        """
        params = []
        if action_filter:
            query += " AND action_type = %s"
            params.append(action_filter)
        if search:
            query += " AND (description LIKE %s OR action_type LIKE %s OR actor_username LIKE %s)"
            pattern = f"%{search}%"
            params.extend([pattern, pattern, pattern])

        query += " ORDER BY created_at DESC, id DESC LIMIT %s"
        params.append(limit)
        rows = query_db(query, params)

        serialized = []
        for r in rows:
            item = dict(r)
            if hasattr(item.get('created_at'), 'isoformat'):
                item['created_at'] = item['created_at'].isoformat()
            serialized.append(item)

        return jsonify({'success': True, 'count': len(serialized), 'data': serialized})
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500
