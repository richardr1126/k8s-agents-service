import os
from unittest.mock import patch

import pytest


@pytest.fixture
def mock_env():
    """Fixture to ensure environment is clean for each test."""
    with patch.dict(os.environ, {}, clear=True):
        yield


@pytest.fixture(autouse=True)
def no_mcp_servers(monkeypatch):
    """Tests don't ask the chat UI for connected MCP servers."""
    from core import settings

    monkeypatch.setattr(settings, "MCP_ENABLED", False)
