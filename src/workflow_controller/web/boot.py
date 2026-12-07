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

"""Web 启动状态诊断路由。"""

from __future__ import annotations

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

router = APIRouter()

BOOT_STATUS_PATH = "/api/v1/boot/status"
_BOOT_LOCK_ERROR = "该目录已有另一个 controller 实例运行"


def boot_status_response(error: str | None, kind: str | None) -> JSONResponse:
    """构造启动状态响应，成功与失败共用同一响应面。"""
    if error is None:
        return JSONResponse({"error": None, "kind": None})
    message = _BOOT_LOCK_ERROR if kind == "instance_already_running" else error
    return JSONResponse(
        {"error": message, "detail": error, "kind": kind or "boot_failed"},
        status_code=503,
    )


@router.get("/boot/status")
async def boot_status(request: Request) -> JSONResponse:
    """返回 Web 启动错误，供前端初始化前展示。"""
    return boot_status_response(
        getattr(request.app.state, "boot_error", None),
        getattr(request.app.state, "boot_error_kind", None),
    )
