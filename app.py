#!/usr/bin/env python3
"""PCM LAB · 模拟信号数字化过程的仿真

一个只依赖 Python 标准库的小型 Web 应用：
    - Python 负责采样、量化、编码、重建、频谱计算与界面文案
    - 浏览器负责绘制波形、动画和交互
    - 启动后可用电脑和同一 Wi-Fi 下的手机访问

用法：
    python app.py                 # 默认监听 0.0.0.0:8000
    python app.py --port 8080     # 换一个端口
    python app.py --host 127.0.0.1  # 只允许本机访问
    python app.py --open          # 启动后自动打开浏览器
"""

from __future__ import annotations

import argparse
import errno
import json
import mimetypes
import os
import socket
import sys
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

import sim


BASE_DIR = Path(__file__).resolve().parent
WEB_ROOT = (BASE_DIR / "web").resolve()
INDEX_FILE = WEB_ROOT / "index.html"

MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".webmanifest": "application/manifest+json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".txt": "text/plain; charset=utf-8",
}


class PcmLabHandler(BaseHTTPRequestHandler):
    server_version = "PcmLab/1.0"
    protocol_version = "HTTP/1.1"

    # ---------- 基础响应 ----------
    def _send_bytes(self, status, body, content_type, cache_control="no-cache", head_only=False):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache_control)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        if not head_only:
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass

    def _send_json(self, payload, status=200, head_only=False):
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
        self._send_bytes(status, body, "application/json; charset=utf-8", "no-store", head_only)

    def _send_error_json(self, status, message):
        self._send_json({"error": message}, status=status)

    def _resolve_public_file(self, request_path):
        """把 URL 路径映射到 web/ 目录下的文件，并阻止目录穿越。"""
        raw_path = unquote(request_path)
        if raw_path in ("", "/"):
            raw_path = "/index.html"
        if raw_path == "/favicon.ico":
            raw_path = "/icons/favicon-32.png"

        relative = raw_path.lstrip("/")
        candidate = (WEB_ROOT / relative).resolve()
        try:
            candidate.relative_to(WEB_ROOT)
        except ValueError:
            return None
        if not candidate.is_file():
            return None
        return candidate

    def _serve_file(self, file_path, head_only=False):
        suffix = file_path.suffix.lower()
        content_type = MIME_TYPES.get(suffix) or mimetypes.guess_type(str(file_path))[0] or "application/octet-stream"
        try:
            body = file_path.read_bytes()
        except OSError:
            self._send_error_json(404, "文件无法读取")
            return
        self._send_bytes(200, body, content_type, "no-cache", head_only)

    # ---------- 路由 ----------
    def _handle_request(self, head_only=False):
        parsed = urlsplit(self.path)
        route = parsed.path

        if route == "/api/simulate":
            query = parse_qs(parsed.query, keep_blank_values=True)
            raw = {key: values[-1] for key, values in query.items() if values}
            try:
                payload = sim.get_payload(raw)
            except Exception as exc:  # 避免把堆栈直接抛给浏览器
                self._send_error_json(500, "仿真计算失败：{}".format(exc))
                return
            self._send_json(payload, head_only=head_only)
            return

        if route == "/api/health":
            self._send_json({"ok": True, "engine": "python", "python": sys.version.split()[0]}, head_only=head_only)
            return

        file_path = self._resolve_public_file(route)
        if file_path is None:
            self._send_error_json(404, "页面不存在")
            return
        self._serve_file(file_path, head_only=head_only)

    def do_GET(self):
        self._handle_request(head_only=False)

    def do_HEAD(self):
        self._handle_request(head_only=True)

    # 控制台保持干净，只在异常时输出信息。
    def log_message(self, fmt, *args):
        return


class PcmLabServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def handle_error(self, request, client_address):
        # 浏览器关闭页面、手机切换网络时会主动断开 keep-alive 连接；
        # 这类正常断连不往控制台打印堆栈，其它异常仍然照常报告。
        error = sys.exc_info()[1]
        if isinstance(error, (ConnectionResetError, ConnectionAbortedError, BrokenPipeError, TimeoutError)):
            return
        super().handle_error(request, client_address)


def get_lan_addresses():
    """返回本机可能被手机访问的局域网 IPv4 地址。"""
    addresses = []

    def add(ip):
        if ip and not ip.startswith("127.") and ip not in addresses:
            addresses.append(ip)

    # UDP connect 不会真正发送数据，只用于让操作系统选择出口网卡。
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.settimeout(0.3)
            sock.connect(("10.255.255.255", 1))
            add(sock.getsockname()[0])
    except OSError:
        pass

    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            add(info[4][0])
    except OSError:
        pass

    return addresses


def find_free_port(host, start_port, attempts=20):
    """从 start_port 开始寻找可绑定端口，避免常见端口冲突。"""
    last_error = None
    for port in range(start_port, start_port + attempts):
        try:
            server = PcmLabServer((host, port), PcmLabHandler)
            return server, port
        except OSError as exc:
            last_error = exc
            if exc.errno in (errno.EADDRINUSE, errno.EACCES, errno.EADDRNOTAVAIL):
                continue
            raise
    raise OSError("无法绑定端口 {}–{}：{}".format(start_port, start_port + attempts - 1, last_error))


def print_banner(host, port):
    local_url = "http://127.0.0.1:{}".format(port)
    lan_addresses = get_lan_addresses() if host in ("0.0.0.0", "::", "") else []

    print()
    print("  PCM LAB · 模拟信号数字化过程的仿真")
    print("  引擎：Python {}（仅标准库，无需安装第三方依赖）".format(sys.version.split()[0]))
    print("  " + "─" * 50)
    print("  本机访问：{}".format(local_url))
    if host in ("0.0.0.0", "::", ""):
        if lan_addresses:
            for index, address in enumerate(lan_addresses):
                label = "手机访问：" if index == 0 else "          "
                print("  {}{}   （与电脑连接同一 Wi-Fi）".format(label, "http://{}:{}".format(address, port)))
        else:
            print("  手机访问：未找到局域网地址，请检查当前网络连接")
    else:
        print("  监听地址：{}（仅本机可访问；如需手机访问请用 --host 0.0.0.0）".format(host))
    print("  " + "─" * 50)
    print("  按 Ctrl + C 停止服务")
    print(flush=True)


def main(argv=None):
    parser = argparse.ArgumentParser(description="PCM LAB · 模拟信号数字化过程的仿真")
    parser.add_argument("--host", default=os.environ.get("PCM_HOST", "0.0.0.0"), help="监听地址，默认 0.0.0.0")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PCM_PORT", os.environ.get("PORT", "8000"))), help="端口，默认 8000")
    parser.add_argument("--open", action="store_true", help="启动后自动用默认浏览器打开")
    args = parser.parse_args(argv)

    try:
        server, actual_port = find_free_port(args.host, args.port)
    except OSError as exc:
        print("启动失败：{}".format(exc), file=sys.stderr)
        return 1

    if actual_port != args.port:
        print("端口 {} 已被占用，已自动改用 {}。".format(args.port, actual_port))

    print_banner(args.host, actual_port)
    if args.open:
        webbrowser.open("http://127.0.0.1:{}".format(actual_port))

    try:
        server.serve_forever(poll_interval=0.4)
    except KeyboardInterrupt:
        print("\n  已停止 PCM LAB，再见。")
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
