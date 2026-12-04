import json
import queue
import threading
import time
from contextlib import contextmanager
import pymysql
import pymysql.cursors
from datetime import date, datetime
from flask import g, has_request_context
from werkzeug.security import generate_password_hash
from config import Config
from rbac import (
    ROLE_SUPER_ADMIN, ROLE_LIBRARIAN, ROLE_STAFF,
    DEFAULT_LIBRARIAN_PERMISSIONS, DEFAULT_STAFF_PERMISSIONS,
    DEFAULT_APP_SETTINGS, normalize_staff_allowed_permissions
)

_POOL_MAX_SIZE = 12
_CONN_POOL = queue.LifoQueue(maxsize=_POOL_MAX_SIZE)
_SETTINGS_LOCK = threading.Lock()
_SETTINGS_CACHE = {'data': None, 'expires_at': 0.0}
_SETTINGS_TTL_SECS = 30.0

_SYNC_LOCK = threading.Lock()
_SYNC_STATE = {'last_ts': 0.0, 'last_date': None}
_SYNC_TTL_SECS = 60.0


def get_db_connection(use_db=True):
    """Establish and return a fresh PyMySQL database connection."""
    params = {
        'host': Config.DB_HOST,
        'port': Config.DB_PORT,
        'user': Config.DB_USER,
        'password': Config.DB_PASSWORD,
        'charset': 'utf8mb4',
        'cursorclass': pymysql.cursors.DictCursor,
        'autocommit': True,
        'connect_timeout': 5,
    }
    if use_db:
        params['database'] = Config.DB_NAME

    return pymysql.connect(**params)


@contextmanager
def pooled_connection():
    """Borrow a warm MySQL connection from the pool and verify liveness."""
    conn = None
    try:
        conn = _CONN_POOL.get_nowait()
        conn.ping(reconnect=True)
    except queue.Empty:
        conn = get_db_connection()
    except Exception:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
        conn = get_db_connection()

    broken = False
    try:
        yield conn
    except pymysql.Error:
        broken = True
        raise
    finally:
        if broken:
            try:
                conn.close()
            except Exception:
                pass
        else:
            try:
                _CONN_POOL.put_nowait(conn)
            except queue.Full:
                try:
                    conn.close()
                except Exception:
                    pass


def query_db(query, args=(), one=False):
    """Execute a query using a pooled connection and fetch dictionary records."""
    with pooled_connection() as conn:
        with conn.cursor() as cursor:
            cursor.execute(query, args)
            rv = cursor.fetchall()
            return (rv[0] if rv else None) if one else rv


def execute_db(query, args=()):
    """Execute an UPDATE / DELETE / INSERT command using a pooled connection."""
    with pooled_connection() as conn:
        with conn.cursor() as cursor:
            return cursor.execute(query, args)


def insert_db(query, args=()):
    """Execute an INSERT command using a pooled connection and return last insert ID."""
    with pooled_connection() as conn:
        with conn.cursor() as cursor:
            cursor.execute(query, args)
            return cursor.lastrowid

def log_activity(action_type, description, entity_type=None, entity_id=None, actor_user=None):
    """Record an audit trail activity log with optional actor attribution."""
    try:
        user = actor_user
        if user is None and has_request_context():
            user = getattr(g, 'current_user', None)

        actor_user_id = user.get('id') if user else None
        actor_username = user.get('username') if user else None
        actor_role = user.get('role') if user else None

        query = """
            INSERT INTO activity_logs (
                action_type, description, entity_type, entity_id,
                actor_user_id, actor_username, actor_role, created_at
            )
            VALUES (%s, %s, %s, %s, %s, %s, %s, NOW())
        """
        execute_db(query, (
            action_type, description, entity_type, entity_id,
            actor_user_id, actor_username, actor_role
        ))
    except Exception as e:
        print(f"[ActivityLog Error]: {e}")


def _clone_settings(src):
    cloned = dict(src)
    if isinstance(src.get('staff_allowed_permissions'), dict):
        cloned['staff_allowed_permissions'] = dict(src['staff_allowed_permissions'])
    return cloned


def invalidate_settings_cache():
    with _SETTINGS_LOCK:
        _SETTINGS_CACHE['data'] = None
        _SETTINGS_CACHE['expires_at'] = 0.0


def get_app_settings():
    """Load application-level & security settings with an in-memory 30s TTL cache."""
    now = time.monotonic()
    with _SETTINGS_LOCK:
        if _SETTINGS_CACHE['data'] is not None and now < _SETTINGS_CACHE['expires_at']:
            return _clone_settings(_SETTINGS_CACHE['data'])

    settings = {
        k: (dict(v) if isinstance(v, dict) else v)
        for k, v in DEFAULT_APP_SETTINGS.items()
    }
    try:
        rows = query_db("SELECT setting_key, setting_value FROM app_settings")
        raw_map = {r['setting_key']: r['setting_value'] for r in rows}

        def _bool(val, default):
            if val is None:
                return default
            return str(val).strip().lower() in ('true', '1', 'yes', 'on')

        def _int(val, default, min_v=0):
            try:
                return max(min_v, int(val))
            except (TypeError, ValueError):
                return default

        def _float(val, default, min_v=0.0):
            try:
                return max(min_v, float(val))
            except (TypeError, ValueError):
                return default

        if 'library_name' in raw_map and raw_map['library_name'].strip():
            settings['library_name'] = raw_map['library_name'].strip()
        settings['default_loan_days'] = _int(raw_map.get('default_loan_days'), settings['default_loan_days'], 1)
        settings['fine_per_day'] = _float(raw_map.get('fine_per_day'), settings['fine_per_day'], 0.0)
        settings['max_renewals'] = _int(raw_map.get('max_renewals'), settings['max_renewals'], 0)
        settings['allow_librarian_create_staff'] = _bool(raw_map.get('allow_librarian_create_staff'), settings['allow_librarian_create_staff'])
        settings['allow_librarian_create_librarian'] = _bool(raw_map.get('allow_librarian_create_librarian'), settings['allow_librarian_create_librarian'])
        settings['enforce_staff_permission_cap'] = _bool(raw_map.get('enforce_staff_permission_cap'), settings['enforce_staff_permission_cap'])
        if 'staff_allowed_permissions' in raw_map:
            settings['staff_allowed_permissions'] = normalize_staff_allowed_permissions(raw_map['staff_allowed_permissions'])
        settings['min_password_length'] = _int(raw_map.get('min_password_length'), settings['min_password_length'], 4)
        settings['require_strong_password'] = _bool(raw_map.get('require_strong_password'), settings['require_strong_password'])
        settings['max_failed_login_attempts'] = _int(raw_map.get('max_failed_login_attempts'), settings['max_failed_login_attempts'], 1)
        settings['lockout_minutes'] = _int(raw_map.get('lockout_minutes'), settings['lockout_minutes'], 1)
        settings['session_timeout_minutes'] = _int(raw_map.get('session_timeout_minutes'), settings['session_timeout_minutes'], 5)
        settings['maintenance_mode'] = _bool(raw_map.get('maintenance_mode'), settings['maintenance_mode'])
        with _SETTINGS_LOCK:
            _SETTINGS_CACHE['data'] = _clone_settings(settings)
            _SETTINGS_CACHE['expires_at'] = time.monotonic() + _SETTINGS_TTL_SECS
    except Exception as e:
        print(f"[Settings Load Notice]: {e}")
    return settings


def save_app_settings(updates, updated_by=None):
    """Persist validated application & security settings in a single batch and invalidate cache."""
    descriptions = {
        'library_name': 'Display name of the library system',
        'default_loan_days': 'Default number of days for a book loan',
        'fine_per_day': 'Overdue fine rate per day (₹ INR)',
        'max_renewals': 'Maximum renewals allowed per loan',
        'allow_librarian_create_staff': 'Allow Librarians to create and manage Staff accounts',
        'allow_librarian_create_librarian': 'Allow authorized Librarians to create/promote Librarian accounts',
        'enforce_staff_permission_cap': 'Enforce Librarian permission ceiling on Staff accounts',
        'staff_allowed_permissions': 'Permissions that Super Admin permits Staff accounts to hold',
        'min_password_length': 'Minimum password length for user accounts',
        'require_strong_password': 'Require uppercase, lowercase, and digit in passwords',
        'max_failed_login_attempts': 'Maximum failed logins before temporary lockout',
        'lockout_minutes': 'Account lockout duration in minutes',
        'session_timeout_minutes': 'Inactivity session timeout in minutes',
        'maintenance_mode': 'Restrict portal access exclusively to Super Admin',
    }

    batch = []
    for key, val in updates.items():
        if key not in DEFAULT_APP_SETTINGS:
            continue
        if key == 'staff_allowed_permissions':
            serialized = json.dumps(normalize_staff_allowed_permissions(val))
        elif isinstance(val, bool):
            serialized = 'true' if val else 'false'
        else:
            serialized = str(val)
        batch.append((key, serialized, descriptions.get(key, ''), updated_by))

    if batch:
        with pooled_connection() as conn:
            with conn.cursor() as cursor:
                cursor.executemany("""
                    INSERT INTO app_settings (setting_key, setting_value, description, updated_by)
                    VALUES (%s, %s, %s, %s)
                    ON DUPLICATE KEY UPDATE
                        setting_value = VALUES(setting_value),
                        updated_by = VALUES(updated_by)
                """, batch)

    invalidate_settings_cache()
    if 'fine_per_day' in updates:
        sync_overdue_loans_and_fines(force=True)


def ensure_rbac_schema():
    """Idempotently create/upgrade RBAC tables and seed initial hierarchy accounts."""
    try:
        execute_db("""
            CREATE TABLE IF NOT EXISTS `users` (
                `id` INT AUTO_INCREMENT PRIMARY KEY,
                `user_code` VARCHAR(30) NOT NULL UNIQUE,
                `username` VARCHAR(80) NOT NULL UNIQUE,
                `full_name` VARCHAR(150) NOT NULL,
                `email` VARCHAR(150) NOT NULL UNIQUE,
                `phone` VARCHAR(30) DEFAULT NULL,
                `password_hash` VARCHAR(255) NOT NULL,
                `role` ENUM('SUPER_ADMIN', 'LIBRARIAN', 'STAFF') NOT NULL DEFAULT 'STAFF',
                `status` ENUM('Active', 'Inactive', 'Suspended') NOT NULL DEFAULT 'Active',
                `permissions` TEXT NOT NULL,
                `created_by` INT DEFAULT NULL,
                `failed_login_attempts` INT NOT NULL DEFAULT 0,
                `locked_until` DATETIME DEFAULT NULL,
                `session_version` INT NOT NULL DEFAULT 1,
                `last_login_at` DATETIME DEFAULT NULL,
                `notes` VARCHAR(255) DEFAULT NULL,
                `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON DELETE SET NULL,
                INDEX `idx_users_role` (`role`),
                INDEX `idx_users_status` (`status`),
                INDEX `idx_users_created_by` (`created_by`)
            ) ENGINE=InnoDB
        """)

        execute_db("""
            CREATE TABLE IF NOT EXISTS `app_settings` (
                `setting_key` VARCHAR(100) PRIMARY KEY,
                `setting_value` TEXT NOT NULL,
                `description` VARCHAR(255) DEFAULT NULL,
                `updated_by` INT DEFAULT NULL,
                `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
            ) ENGINE=InnoDB
        """)

        # Upgrade activity_logs columns if missing on an existing DB
        existing_cols = {
            row['COLUMN_NAME']
            for row in query_db("""
                SELECT COLUMN_NAME
                FROM INFORMATION_SCHEMA.COLUMNS
                WHERE TABLE_SCHEMA = %s AND TABLE_NAME = 'activity_logs'
            """, (Config.DB_NAME,))
        }
        if 'actor_user_id' not in existing_cols:
            execute_db("ALTER TABLE activity_logs ADD COLUMN actor_user_id INT DEFAULT NULL")
        if 'actor_username' not in existing_cols:
            execute_db("ALTER TABLE activity_logs ADD COLUMN actor_username VARCHAR(80) DEFAULT NULL")
        if 'actor_role' not in existing_cols:
            execute_db("ALTER TABLE activity_logs ADD COLUMN actor_role VARCHAR(30) DEFAULT NULL")

        # Ensure performance indexes on loans and activity_logs
        existing_indexes = {
            (r['TABLE_NAME'], r['INDEX_NAME'])
            for r in query_db("""
                SELECT TABLE_NAME, INDEX_NAME
                FROM INFORMATION_SCHEMA.STATISTICS
                WHERE TABLE_SCHEMA = %s AND TABLE_NAME IN ('loans', 'activity_logs')
            """, (Config.DB_NAME,))
        }
        if ('loans', 'idx_loans_status_due') not in existing_indexes:
            execute_db("CREATE INDEX idx_loans_status_due ON loans (status, due_date)")
        if ('activity_logs', 'idx_activity_created_at') not in existing_indexes:
            execute_db("CREATE INDEX idx_activity_created_at ON activity_logs (created_at)")

        # Upgrade members table with designation and railway_zone_division if missing
        member_cols = {
            row['COLUMN_NAME']
            for row in query_db("""
                SELECT COLUMN_NAME
                FROM INFORMATION_SCHEMA.COLUMNS
                WHERE TABLE_SCHEMA = %s AND TABLE_NAME = 'members'
            """, (Config.DB_NAME,))
        }
        if 'designation' not in member_cols:
            execute_db("ALTER TABLE members ADD COLUMN designation VARCHAR(120) DEFAULT NULL")
        if 'railway_zone_division' not in member_cols:
            execute_db("ALTER TABLE members ADD COLUMN railway_zone_division VARCHAR(150) DEFAULT NULL")

        # Seed missing default app_settings
        existing_settings = {r['setting_key'] for r in query_db("SELECT setting_key FROM app_settings")}
        missing_defaults = {
            k: v for k, v in DEFAULT_APP_SETTINGS.items() if k not in existing_settings
        }
        if missing_defaults:
            save_app_settings(missing_defaults, updated_by=None)
        execute_db(
            "UPDATE app_settings SET description = %s WHERE setting_key = 'fine_per_day'",
            ('Overdue fine rate per day (₹ INR)',)
        )

        # Seed Super Admin if none exists
        super_admin = query_db("SELECT id FROM users WHERE role = %s LIMIT 1", (ROLE_SUPER_ADMIN,), one=True)
        if not super_admin:
            all_true = {k: True for k in DEFAULT_LIBRARIAN_PERMISSIONS}
            sa_id = insert_db("""
                INSERT INTO users (
                    user_code, username, full_name, email, phone, password_hash,
                    role, status, permissions, created_by, notes
                ) VALUES (%s, %s, %s, %s, %s, %s, %s, 'Active', %s, NULL, %s)
            """, (
                'SA-001',
                'superadmin',
                'IRIEEN Super Admin',
                'superadmin@irieen.lms.local',
                '+91 253-240-0001',
                generate_password_hash('Admin@123'),
                ROLE_SUPER_ADMIN,
                json.dumps(all_true),
                'Default Super Administrator account'
            ))
        else:
            sa_id = super_admin['id']

        # Seed default Librarian (test_1) if not present
        lib_user = query_db("SELECT id FROM users WHERE username = 'test_1' LIMIT 1", one=True)
        if not lib_user:
            lib_id = insert_db("""
                INSERT INTO users (
                    user_code, username, full_name, email, phone, password_hash,
                    role, status, permissions, created_by, notes
                ) VALUES (%s, %s, %s, %s, %s, %s, %s, 'Active', %s, %s, %s)
            """, (
                'LIB-001',
                'test_1',
                'IRIEEN Chief Librarian',
                'librarian@irieen.lms.local',
                '+91 253-240-0101',
                generate_password_hash('123456'),
                ROLE_LIBRARIAN,
                json.dumps(DEFAULT_LIBRARIAN_PERMISSIONS),
                sa_id,
                'Default Librarian account created by Super Admin'
            ))
        else:
            lib_id = lib_user['id']

        # Seed default Staff user (staff_1) under test_1 if no STAFF exists yet
        staff_exists = query_db("SELECT id FROM users WHERE role = %s LIMIT 1", (ROLE_STAFF,), one=True)
        if not staff_exists:
            insert_db("""
                INSERT INTO users (
                    user_code, username, full_name, email, phone, password_hash,
                    role, status, permissions, created_by, notes
                ) VALUES (%s, %s, %s, %s, %s, %s, %s, 'Active', %s, %s, %s)
            """, (
                'STF-001',
                'staff_1',
                'Circulation Desk Staff',
                'staff1@irieen.lms.local',
                '+91 253-240-0201',
                generate_password_hash('123456'),
                ROLE_STAFF,
                json.dumps(DEFAULT_STAFF_PERMISSIONS),
                lib_id,
                'Sample staff account created under Chief Librarian'
            ))
    except Exception as e:
        print(f"[RBAC Schema Init Error]: {e}")


def sync_overdue_loans_and_fines(force=False):
    """
    Identify overdue loans and sync/generate unpaid fines using set-based SQL.
    Throttled with a 60s TTL (and date-rollover check) unless force=True.
    """
    try:
        today = date.today()
        now_mono = time.monotonic()
        with _SYNC_LOCK:
            if (
                not force
                and _SYNC_STATE['last_date'] == today
                and (now_mono - _SYNC_STATE['last_ts']) < _SYNC_TTL_SECS
            ):
                return
            _SYNC_STATE['last_ts'] = now_mono
            _SYNC_STATE['last_date'] = today

        settings = get_app_settings()
        fine_per_day = float(settings.get('fine_per_day', Config.FINE_PER_DAY))

        with pooled_connection() as conn:
            with conn.cursor() as cursor:
                # 1. Mark overdue issued loans in a single set-based UPDATE
                cursor.execute("""
                    UPDATE loans
                    SET status = 'OVERDUE'
                    WHERE status = 'ISSUED' AND due_date < %s AND return_date IS NULL
                """, (today,))

                # 2. Update existing UNPAID fines in one bulk JOIN UPDATE
                cursor.execute("""
                    UPDATE fines f
                    JOIN loans l ON f.loan_id = l.id
                    SET f.days_overdue = GREATEST(0, DATEDIFF(%s, l.due_date)),
                        f.fine_rate_per_day = %s,
                        f.amount = GREATEST(0, DATEDIFF(%s, l.due_date)) * %s,
                        f.notes = CONCAT(GREATEST(0, DATEDIFF(%s, l.due_date)), ' days overdue')
                    WHERE l.status IN ('ISSUED', 'OVERDUE')
                      AND l.due_date < %s
                      AND l.return_date IS NULL
                      AND f.status = 'UNPAID'
                """, (today, fine_per_day, today, fine_per_day, today, today))

                # 3. Insert missing fine rows for overdue loans in one bulk INSERT...SELECT
                if fine_per_day > 0:
                    cursor.execute("""
                        INSERT INTO fines (loan_id, member_id, amount, fine_rate_per_day, days_overdue, status, notes)
                        SELECT l.id,
                               l.member_id,
                               GREATEST(0, DATEDIFF(%s, l.due_date)) * %s,
                               %s,
                               GREATEST(0, DATEDIFF(%s, l.due_date)),
                               'UNPAID',
                               CONCAT(GREATEST(0, DATEDIFF(%s, l.due_date)), ' days overdue')
                        FROM loans l
                        LEFT JOIN fines f ON f.loan_id = l.id
                        WHERE l.status IN ('ISSUED', 'OVERDUE')
                          AND l.due_date < %s
                          AND l.return_date IS NULL
                          AND f.id IS NULL
                          AND GREATEST(0, DATEDIFF(%s, l.due_date)) > 0
                    """, (today, fine_per_day, fine_per_day, today, today, today, today))
    except Exception as e:
        print(f"[SyncOverdue Error]: {e}")
