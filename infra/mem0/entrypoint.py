"""Load Compose secrets only inside Mem0; execute the unmodified upstream server."""
import os
from pathlib import Path
import subprocess
import sys

if os.environ.get("AUTH_DISABLED", "false").lower() not in ("false", "0", ""):
    sys.exit("AgentOS requires upstream Mem0 authentication")
os.environ.pop("AUTH_DISABLED", None)
os.environ.pop("ADMIN_API_KEY", None)
for name in ("POSTGRES_PASSWORD", "JWT_SECRET", "OPENAI_API_KEY"):
    secret_path = os.environ.pop(name + "_FILE", None)
    if not secret_path:
        sys.exit(name + "_FILE is required")
    value = Path(secret_path).read_text().strip()
    if not value:
        sys.exit("provider_not_configured" if name == "OPENAI_API_KEY" else "Required private credential is empty")
    os.environ[name] = value
os.environ["MEM0_TELEMETRY"] = "false"
os.environ["MEM0_DEFAULT_LLM_MODEL"] = "gpt-5-mini"
os.environ["MEM0_DEFAULT_EMBEDDER_MODEL"] = "text-embedding-3-small"
os.setgroups([])
os.setgid(10001)
os.setuid(10001)
subprocess.run([sys.executable, "-m", "alembic", "upgrade", "head"], check=True)
os.execv(sys.executable, [sys.executable, "-m", "uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000", "--no-access-log"])
