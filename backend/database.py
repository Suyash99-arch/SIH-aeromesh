import logging
import os
import re
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator

from sqlalchemy import create_engine, text
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker

logger = logging.getLogger(__name__)


class Base(DeclarativeBase):
    pass


def normalize_database_url(url: str | None) -> str | None:
    """
    Normalize DATABASE_URL for SQLAlchemy 2.0 and psycopg v3 driver.
    Rewrites legacy 'postgres://' and standard 'postgresql://' to 'postgresql+psycopg://'.
    Preserves existing 'postgresql+psycopg://' and other schemes (like sqlite://).
    """
    if not url:
        return None
    trimmed = str(url).strip()
    if not trimmed:
        return None
    if trimmed.startswith("postgres://"):
        return "postgresql+psycopg://" + trimmed[len("postgres://"):]
    if trimmed.startswith("postgresql://"):
        return "postgresql+psycopg://" + trimmed[len("postgresql://"):]
    if trimmed.startswith("postgresql+psycopg2://"):
        return "postgresql+psycopg://" + trimmed[len("postgresql+psycopg2://"):]
    return trimmed


def mask_database_url(url: str | None) -> str:
    """
    Safely mask credentials in a database URL so it can be logged or returned in error messages.
    """
    if not url:
        return ""
    try:
        from urllib.parse import urlsplit, urlunsplit
        parts = urlsplit(str(url).strip())
        if parts.password:
            netloc = parts.netloc.replace(f":{parts.password}@", ":***@")
            return urlunsplit((parts.scheme, netloc, parts.path, parts.query, parts.fragment))
        return str(url).strip()
    except Exception:
        return "<sanitized-url>"


def summarize_database_error(error: BaseException, database_url: str | None = None) -> str:
    """Return a short diagnostic with URL credentials removed for API responses."""
    summary = str(error).strip() or type(error).__name__
    if database_url:
        normalized = normalize_database_url(database_url)
        for candidate in (database_url, normalized):
            if candidate:
                summary = summary.replace(candidate, mask_database_url(candidate))
        try:
            from urllib.parse import urlsplit
            parsed = urlsplit(database_url)
            if parsed.password:
                summary = summary.replace(parsed.password, "***")
        except Exception:
            pass
    summary = re.sub(
        r"(?i)(postgres(?:ql)?(?:\+\w+)?://[^:/@\s]+:)[^@\s]+(@)",
        r"\1***\2",
        summary,
    )
    return summary[:500]


def validate_production_database_url(url: str | None) -> tuple[bool, str]:
    """
    Validate that DATABASE_URL is configured correctly for production.
    Returns (is_valid, error_message).
    Ensures URL is present, uses a PostgreSQL scheme, and prevents password leakage.
    """
    if not url or not str(url).strip():
        return False, "DATABASE_URL is missing. Production requires a PostgreSQL database (e.g. Render Postgres). JSON storage fallback is strictly forbidden."
    
    raw = str(url).strip()
    normalized = normalize_database_url(raw)
    masked = mask_database_url(normalized)
    
    try:
        from urllib.parse import urlsplit
        scheme = urlsplit(raw).scheme.lower()
    except Exception as exc:
        return False, f"DATABASE_URL format is invalid: {exc}. [Sanitized URL: {masked}]"
        
    valid_schemes = {"postgres", "postgresql", "postgresql+psycopg", "postgresql+psycopg2"}
    if scheme not in valid_schemes:
        return False, (
            f"DATABASE_URL scheme '{scheme}' is invalid. Production requires a PostgreSQL database "
            f"(e.g., 'postgresql://user:pass@host:5432/dbname' or 'postgresql+psycopg://...'). [Sanitized URL: {masked}]. "
            f"JSON storage fallback is strictly forbidden."
        )
    return True, ""


def get_database_url() -> str | None:
    raw = os.getenv("DATABASE_URL", "").strip()
    if not raw:
        env_data_dir = os.getenv("AEROMESH_DATA_DIR", "").strip()
        data_dir = Path(env_data_dir) if env_data_dir else (Path(__file__).resolve().parent.parent / "data")
        data_dir.mkdir(parents=True, exist_ok=True)
        db_file = data_dir / "aeromesh.db"
        return f"sqlite:///{db_file.as_posix()}"
    return normalize_database_url(raw)


def _postgres_connect_args(url: str) -> dict:
    if not url.startswith("postgresql+psycopg://"):
        return {}
    try:
        from urllib.parse import parse_qsl, urlsplit
        parts = urlsplit(url)
        host = (parts.hostname or "").lower()
        query_params = dict(parse_qsl(parts.query, keep_blank_values=True))
        if "sslmode" not in query_params and host not in ("", "localhost", "127.0.0.1", "::1", "postgres"):
            return {"sslmode": "require"}
    except Exception:
        pass
    return {}


def create_database_engine(database_url: str | None = None):
    url = normalize_database_url(database_url) if database_url else get_database_url()
    if not url:
        return None
    connect_args = (
        {"check_same_thread": False, "timeout": 30.0}
        if url.startswith("sqlite")
        else _postgres_connect_args(url)
    )
    engine_kwargs = {"future": True, "pool_pre_ping": True, "connect_args": connect_args}
    if not url.startswith("sqlite"):
        engine_kwargs.update(pool_size=5, max_overflow=5, pool_recycle=300, pool_timeout=15)
    engine = create_engine(url, **engine_kwargs)
    if url.startswith("sqlite"):
        from sqlalchemy import event
        @event.listens_for(engine, "connect")
        def set_sqlite_pragma(dbapi_connection, connection_record):
            cursor = dbapi_connection.cursor()
            cursor.execute("PRAGMA journal_mode=WAL")
            cursor.execute("PRAGMA synchronous=NORMAL")
            cursor.close()
    return engine


_cached_engine = None
_cached_db_url = None

def get_configured_engine():
    """Resolve DATABASE_URL lazily with singleton caching so engine and connection pools are reused."""
    global _cached_engine, _cached_db_url
    url = get_database_url()
    if not url:
        _cached_engine = None
        _cached_db_url = None
        return None
    if _cached_engine is not None and _cached_db_url == url:
        return _cached_engine
    _cached_engine = create_database_engine(url)
    _cached_db_url = url
    return _cached_engine


@contextmanager
def session_scope(database_engine=None) -> Iterator[Session]:
    active_engine = database_engine or get_configured_engine()
    if active_engine is None:
        raise RuntimeError("DATABASE_URL is not configured")
    factory = sessionmaker(bind=active_engine, autoflush=False, autocommit=False, expire_on_commit=False)
    session = factory()
    try:
        yield session
        session.commit()
    except Exception:
        session.rollback()
        raise
    finally:
        session.close()


def init_database(database_engine=None) -> None:
    active_engine = database_engine or get_configured_engine()
    if active_engine is None:
        raise RuntimeError("DATABASE_URL is not configured")
    from .models import Base as ModelBase

    ModelBase.metadata.create_all(active_engine)


def run_database_migrations(database_url: str | None = None) -> bool:
    """Initialize a fresh schema or apply Alembic migrations at startup.

    Failures are logged with their original traceback and re-raised so the API
    can enter degraded mode while preserving the actual startup diagnostic.
    """
    url = database_url or get_database_url()
    if not url:
        raise RuntimeError("DATABASE_URL is not configured; Alembic migrations cannot run")
    root_dir = Path(__file__).resolve().parent.parent
    alembic_cfg_path = root_dir / "alembic.ini"
    if not alembic_cfg_path.exists():
        raise FileNotFoundError(f"Alembic configuration file is missing: {alembic_cfg_path}")

    dialect = url.split(":", 1)[0]
    engine = None
    try:
        from alembic import command
        from alembic.config import Config
        from sqlalchemy import inspect
        from .models import Base as ModelBase

        engine = create_database_engine(url)
        if engine is None:
            raise RuntimeError("Could not create a database engine for Alembic")

        alembic_cfg = Config(str(alembic_cfg_path))
        # Ensure script_location is resolved to the absolute path so migrations
        # work regardless of the process's current working directory.
        alembic_cfg.set_main_option("script_location", str(root_dir / "backend" / "alembic"))
        # ConfigParser treats '%' as interpolation syntax; doubling it here
        # preserves percent-encoded URL credentials without exposing them.
        alembic_cfg.set_main_option("sqlalchemy.url", url.replace("%", "%%"))

        inspector = inspect(engine)
        existing_tables = set(inspector.get_table_names())
        application_tables = set(ModelBase.metadata.tables)
        is_fresh_database = (
            "alembic_version" not in existing_tables
            and not (existing_tables & application_tables)
        )

        if is_fresh_database:
            logger.info("No Alembic version or application tables found; creating fresh schema (dialect: %s)", dialect)
            with engine.begin() as connection:
                if dialect.startswith("postgresql") and os.getenv("AEROMESH_POSTGIS", "1").strip().lower() not in ("0", "false", "off", "no"):
                    try:
                        with connection.begin_nested():
                            connection.execute(text("CREATE EXTENSION IF NOT EXISTS postgis"))
                    except Exception as exc:
                        logger.warning("PostGIS extension not enabled (continuing without PostGIS): %s", exc)
                ModelBase.metadata.create_all(connection)
            command.stamp(alembic_cfg, "head")
            logger.info("Fresh schema created and stamped at Alembic head")
        else:
            logger.info("Starting Alembic upgrade to head (database dialect: %s)", dialect)
            command.upgrade(alembic_cfg, "head")
            logger.info("Alembic upgrade to head completed successfully")
        return True
    except Exception:
        logger.exception("Alembic schema initialization/upgrade failed (dialect: %s); original traceback follows", dialect)
        raise
    finally:
        if engine is not None:
            engine.dispose()


def check_database(database_engine=None) -> bool:
    active_engine = database_engine or get_configured_engine()
    if active_engine is None:
        return False
    for attempt in range(2):
        try:
            with active_engine.connect() as connection:
                connection.execute(text("SELECT 1"))
            return True
        except Exception:
            if attempt == 0:
                import time
                time.sleep(0.4)
    return False
