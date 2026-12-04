import time
from functools import wraps
from flask import g, jsonify, request, session
from database import get_app_settings, query_db
from rbac import (
    ROLE_SUPER_ADMIN, ROLE_LIBRARIAN, ROLE_STAFF,
    compute_effective_permissions, sanitize_user_for_response
)


def load_authenticated_user():
    """
    Validate Flask session against MySQL on every request.
    Returns (user_dict, effective_permissions, settings, error_response_tuple_or_None).
    """
    user_id = session.get('user_id')
    sess_ver = session.get('session_version')
    if not user_id or sess_ver is None:
        return None, None, None, (
            jsonify({'success': False, 'error': 'Authentication required. Please sign in.', 'code': 'AUTH_REQUIRED'}),
            401,
        )

    settings = get_app_settings()

    # Check inactivity timeout
    last_active = session.get('last_active_ts')
    timeout_secs = int(settings.get('session_timeout_minutes', 480)) * 60
    now_ts = time.time()
    if last_active and (now_ts - float(last_active)) > timeout_secs:
        session.clear()
        return None, None, None, (
            jsonify({'success': False, 'error': 'Session expired due to inactivity. Please sign in again.', 'code': 'SESSION_EXPIRED'}),
            401,
        )

    user = query_db("""
        SELECT u.*,
               c.username AS creator_username,
               c.full_name AS creator_name,
               c.role AS creator_role,
               c.status AS creator_status,
               c.permissions AS creator_permissions
        FROM users u
        LEFT JOIN users c ON u.created_by = c.id
        WHERE u.id = %s
    """, (user_id,), one=True)

    if not user:
        session.clear()
        return None, None, None, (
            jsonify({'success': False, 'error': 'Account no longer exists.', 'code': 'AUTH_INVALID'}),
            401,
        )

    if int(user.get('session_version', 1)) != int(sess_ver):
        session.clear()
        return None, None, None, (
            jsonify({'success': False, 'error': 'Your session was invalidated by an administrator or password reset.', 'code': 'SESSION_REVOKED'}),
            401,
        )

    if user['status'] != 'Active':
        session.clear()
        return None, None, None, (
            jsonify({
                'success': False,
                'error': f"Access denied: your account is currently {user['status']}. Contact your administrator.",
                'code': 'ACCOUNT_RESTRICTED',
            }),
            403,
        )

    if settings.get('maintenance_mode', False) and user['role'] != ROLE_SUPER_ADMIN:
        return None, None, None, (
            jsonify({
                'success': False,
                'error': 'System is currently in Maintenance Mode. Only Super Admin access is permitted.',
                'code': 'MAINTENANCE_MODE',
            }),
            403,
        )

    creator_user = None
    if user.get('created_by') and user.get('creator_role'):
        creator_user = {
            'id': user['created_by'],
            'username': user.get('creator_username'),
            'full_name': user.get('creator_name'),
            'role': user.get('creator_role'),
            'status': user.get('creator_status'),
            'permissions': user.get('creator_permissions'),
        }

    effective_perms = compute_effective_permissions(user, creator_user=creator_user, settings=settings)

    # Refresh sliding session timestamp at most every 30s to avoid re-signing cookies per request
    if not last_active or (now_ts - float(last_active)) > 30.0:
        session['last_active_ts'] = now_ts

    g.current_user = user
    g.creator_user = creator_user
    g.effective_permissions = effective_perms
    g.app_settings = settings
    return user, effective_perms, settings, None


def require_auth(fn):
    """Ensure the caller has a valid, active authenticated session."""
    @wraps(fn)
    def wrapper(*args, **kwargs):
        if getattr(g, 'current_user', None) is None:
            _, _, _, err = load_authenticated_user()
            if err:
                return err
        return fn(*args, **kwargs)
    return wrapper


def require_super_admin(fn):
    """Restrict endpoint exclusively to Super Admin."""
    @wraps(fn)
    def wrapper(*args, **kwargs):
        if getattr(g, 'current_user', None) is None:
            _, _, _, err = load_authenticated_user()
            if err:
                return err
        if g.current_user['role'] != ROLE_SUPER_ADMIN:
            return jsonify({
                'success': False,
                'error': 'Access denied: Super Admin privileges are required.',
                'code': 'FORBIDDEN_SUPER_ADMIN_ONLY',
            }), 403
        return fn(*args, **kwargs)
    return wrapper


def require_permission(*perm_keys, any_of=False):
    """
    Enforce granular module/feature permissions on backend routes.
    Super Admin always bypasses permission restrictions.
    """
    def decorator(fn):
        @wraps(fn)
        def wrapper(*args, **kwargs):
            if getattr(g, 'current_user', None) is None:
                _, _, _, err = load_authenticated_user()
                if err:
                    return err

            if g.current_user['role'] == ROLE_SUPER_ADMIN:
                return fn(*args, **kwargs)

            perms = getattr(g, 'effective_permissions', {}) or {}
            if any_of:
                allowed = any(bool(perms.get(k, False)) for k in perm_keys)
            else:
                allowed = all(bool(perms.get(k, False)) for k in perm_keys)

            if not allowed:
                return jsonify({
                    'success': False,
                    'error': 'Access denied: you do not have permission to perform this action.',
                    'code': 'FORBIDDEN_PERMISSION',
                    'required_permissions': list(perm_keys),
                }), 403
            return fn(*args, **kwargs)
        return wrapper
    return decorator


def authorize_user_target(actor, actor_perms, target, settings, action='manage'):
    """
    Central hierarchy check when an actor attempts to view/edit/status/reset/delete a target user.
    Returns (allowed: bool, error_message: str | None).
    """
    if not target:
        return False, 'User not found.'

    actor_id = int(actor['id'])
    target_id = int(target['id'])
    actor_role = actor['role']
    target_role = target['role']

    # Nobody can modify their own permissions, role, status, or delete themselves via user-admin endpoints
    if target_id == actor_id and action in ('permissions', 'status', 'delete', 'edit_role'):
        return False, 'You cannot modify your own permissions, role, or account status.'

    if actor_role == ROLE_SUPER_ADMIN:
        return True, None

    if actor_role == ROLE_STAFF:
        return False, 'Staff accounts are not authorized to manage other users.'

    # Actor is LIBRARIAN
    if target_role == ROLE_SUPER_ADMIN:
        return False, 'Librarians cannot access or modify Super Admin accounts.'

    if target_id == actor_id:
        return False, 'Librarians cannot modify their own permissions or account status.'

    # Librarians can only view/manage users created under their own account
    if target.get('created_by') != actor_id:
        return False, 'Access denied: you can only manage accounts created under your own Librarian account.'

    if target_role == ROLE_LIBRARIAN:
        if not (settings.get('allow_librarian_create_librarian', False) and actor_perms.get('users.create_librarian', False)):
            return False, 'You are not authorized to manage Librarian accounts.'
        return True, None

    # Target is STAFF created by this Librarian
    if not settings.get('allow_librarian_create_staff', True):
        return False, 'Staff management by Librarians is currently disabled by Super Admin policy.'

    if action == 'view':
        if not (actor_perms.get('users.view_staff') or actor_perms.get('users.create_staff') or actor_perms.get('users.manage_staff')):
            return False, 'You do not have permission to view staff accounts.'
        return True, None

    if not actor_perms.get('users.manage_staff', False):
        return False, 'You do not have permission to manage staff accounts.'

    return True, None


def get_sanitized_current_user():
    """Return current authenticated user formatted for API responses."""
    return sanitize_user_for_response(
        g.current_user,
        creator_user=getattr(g, 'creator_user', None),
        settings=getattr(g, 'app_settings', None),
    )
