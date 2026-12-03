import json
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

def get_db_connection(use_db=True):
    """Establish and return a PyMySQL database connection."""
    params = {
        'host': Config.DB_HOST,
        'port': Config.DB_PORT,
        'user': Config.DB_USER,
        'password': Config.DB_PASSWORD,
        'charset': 'utf8mb4',
        'cursorclass': pymysql.cursors.DictCursor,
        'autocommit': True
    }
    if use_db:
        params['database'] = Config.DB_NAME
    
    return pymysql.connect(**params)

def query_db(query, args=(), one=False):
    """Execute a query and fetch dictionary records."""
    conn = get_db_connection()
    try:
        with conn.cursor() as cursor:
            cursor.execute(query, args)
            rv = cursor.fetchall()
            return (rv[0] if rv else None) if one else rv
    finally:
        conn.close()

def execute_db(query, args=()):
    """Execute an UPDATE / DELETE / INSERT command and return affected rows."""
    conn = get_db_connection()
    try:
        with conn.cursor() as cursor:
            affected = cursor.execute(query, args)
            return affected
    finally:
        conn.close()

def insert_db(query, args=()):
    """Execute an INSERT command and return the last insert ID."""
    conn = get_db_connection()
    try:
        with conn.cursor() as cursor:
            cursor.execute(query, args)
            return cursor.lastrowid
    finally:
        conn.close()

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


def get_app_settings():
    """Load application-level & security settings from MySQL with safe defaults."""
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
    except Exception as e:
        print(f"[Settings Load Notice]: {e}")
    return settings


def save_app_settings(updates, updated_by=None):
    """Persist validated application & security settings into app_settings."""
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

    for key, val in updates.items():
        if key not in DEFAULT_APP_SETTINGS:
            continue
        if key == 'staff_allowed_permissions':
            serialized = json.dumps(normalize_staff_allowed_permissions(val))
        elif isinstance(val, bool):
            serialized = 'true' if val else 'false'
        else:
            serialized = str(val)

        execute_db("""
            INSERT INTO app_settings (setting_key, setting_value, description, updated_by)
            VALUES (%s, %s, %s, %s)
            ON DUPLICATE KEY UPDATE
                setting_value = VALUES(setting_value),
                updated_by = VALUES(updated_by)
        """, (key, serialized, descriptions.get(key, ''), updated_by))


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


def sync_overdue_loans_and_fines():
    """Automatically identify overdue loans and sync/generate unpaid fines."""
    try:
        settings = get_app_settings()
        fine_per_day = float(settings.get('fine_per_day', Config.FINE_PER_DAY))
        today = date.today()
        # 1. Update loans that have passed due date and are still marked 'ISSUED'
        overdue_loans = query_db("""
            SELECT id, member_id, due_date, DATEDIFF(%s, due_date) AS days_late
            FROM loans
            WHERE status IN ('ISSUED', 'OVERDUE') AND due_date < %s AND return_date IS NULL
        """, (today, today))
        
        for loan in overdue_loans:
            loan_id = loan['id']
            member_id = loan['member_id']
            days_late = max(0, loan['days_late'])
            fine_amount = days_late * fine_per_day
            
            # Update loan status to OVERDUE
            execute_db("UPDATE loans SET status = 'OVERDUE' WHERE id = %s", (loan_id,))
            
            # Check if fine record exists
            existing_fine = query_db("SELECT id, status, amount FROM fines WHERE loan_id = %s", (loan_id,), one=True)
            if existing_fine:
                if existing_fine['status'] == 'UNPAID':
                    execute_db("""
                        UPDATE fines 
                        SET amount = %s, fine_rate_per_day = %s, days_overdue = %s, notes = CONCAT(%s, ' days overdue')
                        WHERE id = %s
                    """, (fine_amount, fine_per_day, days_late, days_late, existing_fine['id']))
            else:
                if fine_amount > 0:
                    insert_db("""
                        INSERT INTO fines (loan_id, member_id, amount, fine_rate_per_day, days_overdue, status, notes)
                        VALUES (%s, %s, %s, %s, %s, 'UNPAID', %s)
                    """, (loan_id, member_id, fine_amount, fine_per_day, days_late, f"{days_late} days overdue"))
    except Exception as e:
        print(f"[SyncOverdue Error]: {e}")
