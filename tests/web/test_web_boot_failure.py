# Copyright (c) 2026 Workflow Controller Contributors
#
# Licensed under the MIT License (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://opensource.org/licenses/MIT
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

"""Web 第二实例启动失败时的诊断响应测试。"""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from workflow_controller.api.core_api import BootError
from workflow_controller.hooks.server import HookServerStartupError
from workflow_controller.web.app import create_app


def test_boot_failure_serves_status_and_diagnostic_response(monkeypatch, tmp_path) -> None:
    """实例锁失败的第二实例保留诊断服务，并返回用户可读错误。"""

    class FakeInstanceAlreadyRunningError(RuntimeError):
        """模拟未来内核的实例锁冲突异常。"""

    dist = tmp_path / "frontend-dist"
    dist.mkdir()
    (dist / "index.html").write_text("spa", encoding="utf-8")
    monkeypatch.setattr(
        "workflow_controller.core.orchestrator.InstanceAlreadyRunningError",
        FakeInstanceAlreadyRunningError,
        raising=False,
    )
    monkeypatch.setattr("workflow_controller.web.spa._frontend_dist", lambda: dist)

    async def fail_boot(*args, **kwargs):
        raise BootError("检测到 test-dir 下已有 controller 实例运行，拒绝启动") from (
            FakeInstanceAlreadyRunningError()
        )

    monkeypatch.setattr("workflow_controller.api.core_api.boot", fail_boot)
    with TestClient(create_app()) as client:
        status = client.get("/api/v1/boot/status")
        session = client.get("/api/v1/sessions")

    assert status.status_code == 503
    assert status.json() == {
        "error": "该目录已有另一个 controller 实例运行",
        "detail": "检测到 test-dir 下已有 controller 实例运行，拒绝启动",
        "kind": "instance_already_running",
    }
    assert session.status_code == 503
    assert session.json()["error"] == "该目录已有另一个 controller 实例运行"
    assert client.get("/").status_code == 200


def test_empty_safe_boot_error_is_normalized(monkeypatch, tmp_path) -> None:
    """空消息的安全启动失败仍返回非空诊断文案。"""
    dist = tmp_path / "frontend-dist"
    dist.mkdir()
    (dist / "index.html").write_text("spa", encoding="utf-8")
    monkeypatch.setattr("workflow_controller.web.spa._frontend_dist", lambda: dist)

    async def fail_boot(*args, **kwargs):
        raise BootError("") from HookServerStartupError()

    monkeypatch.setattr("workflow_controller.api.core_api.boot", fail_boot)
    with TestClient(create_app()) as client:
        response = client.get("/api/v1/boot/status")

    assert response.status_code == 503
    assert response.json()["error"] == "BootError"
    assert response.json()["kind"] == "boot_failed"


def test_post_start_boot_failure_exits_without_diagnostics(monkeypatch) -> None:
    """启动后半程失败退出进程，避免已启动内核资源随诊断服务常驻。"""
    app = create_app()

    async def fail_boot(*args, **kwargs):
        raise RuntimeError("post-start failure")

    monkeypatch.setattr("workflow_controller.api.core_api.boot", fail_boot)
    with pytest.raises(RuntimeError, match="post-start failure"), TestClient(app):
        pass

    assert not hasattr(app.state, "boot_error")
