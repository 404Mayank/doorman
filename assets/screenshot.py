"""Takes assets/approve.png with VHS: Claude wants to install nginx, and doorman's question is up.

Real Claude Code and the real doorman (this checkout's HEAD), with a stand-in for the model, so it needs no
account and shows nothing personal. The question is never answered, so no sudo runs. Needs vhs and ffmpeg. From the
repo root:

    python3 assets/screenshot.py
"""
import json
import os
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PROMPT = "install nginx and start it on boot"
SAYS = "I'll install nginx and enable its service."
COMMAND = "sudo apt install -y nginx && sudo systemctl enable --now nginx"
THEME = {
    "name": "doorman", "background": "#161b22", "foreground": "#e6edf3", "black": "#484f58", "red": "#ff7b72", "green": "#3fb950",
    "yellow": "#d29922", "blue": "#58a6ff", "magenta": "#bc8cff", "cyan": "#39c5cf", "white": "#b1bac4", "brightBlack": "#6e7681",
    "brightRed": "#ffa198", "brightGreen": "#56d364", "brightYellow": "#e3b341", "brightBlue": "#79c0ff", "brightMagenta": "#d2a8ff",
    "brightCyan": "#56d4dd", "brightWhite": "#ffffff", "cursor": "#161b22", "selection": "#264f78",
}  # fmt: skip


class Model(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        # A request without tools isn't the conversation: Claude Code wants a session title, say.
        blocks = [{"type": "text", "text": SAYS}]
        if body.get("tools"):
            blocks.append({"type": "tool_use", "id": "toolu_1", "name": "Bash", "input": {"command": COMMAND, "description": "Install and enable nginx"}})
        message = {"id": f"msg_{id(self)}", "type": "message", "role": "assistant", "model": body.get("model"), "content": [], "stop_reason": None, "stop_sequence": None, "usage": {"input_tokens": 1, "output_tokens": 1}}
        events = [{"type": "message_start", "message": message}]
        for index, block in enumerate(blocks):
            is_text = block["type"] == "text"
            delta = {"type": "text_delta", "text": block["text"]} if is_text else {"type": "input_json_delta", "partial_json": json.dumps(block["input"])}
            events += [
                {"type": "content_block_start", "index": index, "content_block": {**block, **({"text": ""} if is_text else {"input": {}})}},
                {"type": "content_block_delta", "index": index, "delta": delta},
                {"type": "content_block_stop", "index": index},
            ]
        stop = "tool_use" if len(blocks) > 1 else "end_turn"
        events += [{"type": "message_delta", "delta": {"stop_reason": stop, "stop_sequence": None}, "usage": {"output_tokens": 1}}, {"type": "message_stop"}]
        self.reply("text/event-stream", "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events))

    def do_GET(self):
        self.reply("application/json", "{}")

    def reply(self, kind, text):
        self.send_response(200)
        self.send_header("content-type", kind)
        self.send_header("content-length", str(len(text.encode())))
        self.end_headers()
        self.wfile.write(text.encode())

    def log_message(self, *args):
        pass


out = Path("assets/approve.png").resolve()
with tempfile.TemporaryDirectory() as scratch:
    home = Path(scratch)
    for name in ("plugin", "config", "run", "server"):
        (home / name).mkdir(mode=0o700)
    archive = subprocess.run(["git", "archive", "HEAD", ".claude-plugin", "bin", "hooks", "types"], check=True, capture_output=True).stdout
    subprocess.run(["tar", "-x", "-C", str(home / "plugin")], input=archive, check=True)
    server = ThreadingHTTPServer(("127.0.0.1", 0), Model)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    config = {"hasCompletedOnboarding": True, "customApiKeyResponses": {"approved": ["dummy"], "rejected": []}, "projects": {str(home / "server"): {"hasTrustDialogAccepted": True}}}
    (home / "config/.claude.json").write_text(json.dumps(config))
    settings = {"theme": "dark", "spinnerTipsEnabled": False, "permissions": {"allow": ["Bash"], "defaultMode": "default", "disableAutoMode": "disable"}}
    (home / "config/settings.json").write_text(json.dumps(settings))
    environment = {
        **{name: value for name, value in os.environ.items() if not name.startswith(("CLAUDE", "ANTHROPIC"))},
        "CLAUDE_CONFIG_DIR": str(home / "config"), "XDG_RUNTIME_DIR": str(home / "run"),
        "ANTHROPIC_BASE_URL": f"http://127.0.0.1:{server.server_port}", "ANTHROPIC_API_KEY": "dummy",
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1", "DISABLE_AUTOUPDATER": "1",
    }  # fmt: skip
    tape = f"""Output unused.gif
Set Shell "bash"
Set FontFamily "FiraCode Nerd Font Mono"
Set FontSize 22
Set Width 1240
Set Height 760
Set Padding 24
Set Theme {json.dumps(THEME)}
Hide
Type "cd {home}/server && clear && claude --plugin-dir {home}/plugin" Enter
Wait+Screen@30s /for shortcuts/
Type "{PROMPT}"
Sleep 500ms
Enter
Wait+Screen@30s /Run as root/
Sleep 800ms
Show
Screenshot shot.png
Sleep 200ms
"""
    (home / "shot.tape").write_text(tape)
    subprocess.run(["vhs", "shot.tape"], cwd=home, check=True, env=environment, stdout=subprocess.DEVNULL)
    # Without Claude Code's header, and with rounded corners.
    corner = "hypot(max(0,R-min(X,W-1-X)),max(0,R-min(Y,H-1-Y)))".replace("R", "16")
    picture = f"crop=iw:ih-142:0:142,format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='255*clip(16.5-{corner},0,1)'"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(home / "shot.png"), "-vf", picture, str(out)], check=True)
print(out)
