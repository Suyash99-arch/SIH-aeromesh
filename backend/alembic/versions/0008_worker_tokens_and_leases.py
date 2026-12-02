"""Add worker_tokens, worker_heartbeats, and worker_leases tables."""

from alembic import op
import sqlalchemy as sa

from backend.models import Base


revision = "0008_worker_tokens_and_leases"
down_revision = "0007_reconcile_auth_and_mission_columns"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    Base.metadata.create_all(bind)


def downgrade() -> None:
    op.drop_table("worker_leases")
    op.drop_table("worker_heartbeats")
    op.drop_table("worker_tokens")
