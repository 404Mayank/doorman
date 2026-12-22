"""A stand-in for the Messages API. A prompt `RUN: <command>` is answered with a Bash
call for each ` ;; `-separated command, and the results with `DONE`. `BG ` before a command
runs it in the background, `MONITOR ` in the Monitor tool, and `AGENT ` before the whole prompt's
commands has a subagent run them. `LONG` stands for 2500 characters. `results` collects what Claude
and its subagents got back, one entry per turn, and `reminders` what came beside each result."""

import json
from http.server import BaseHTTPRequestHandler
from itertools import count

PORT = 8787
results = []
reminders = []
ids = count(1)


def text_of(content):
    if isinstance(content, str):
        return content
    return "\n".join(text_of(part.get("text") or part.get("content") or "") for part in content)


def answer(messages):
    """The content blocks for the conversation so far."""
    turn = max((i for i, m in enumerate(messages) if m["role"] == "assistant"), default=-1) + 1
    parts = [part for m in messages[turn:] if isinstance(m["content"], list) for part in m["content"]]
    returned = [text_of(part["content"]) for part in parts if part["type"] == "tool_result"]
    last = [m for m in messages if m["role"] == "user"][-1]["content"]
    if returned:
        reminders.append(text_of([part for part in parts if part["type"] == "text"]))
        results.append("\n".join(returned))
        return [{"type": "text", "text": "DONE"}]
    line = next((line for line in text_of(last).splitlines() if line.startswith("RUN: ")), None)
    if line is None:
        return [{"type": "text", "text": "ok"}]
    commands = line[len("RUN: ") :]
    if commands.startswith("AGENT "):
        task = {"description": "Test task", "prompt": "RUN: " + commands[len("AGENT ") :], "subagent_type": "general-purpose"}
        return [tool_use("Agent", task)]
    return [bash(command) for command in commands.split(" ;; ")]


def tool_use(name, given):
    return {"type": "tool_use", "id": f"toolu_{next(ids)}", "name": name, "input": given}


def bash(command):
    if command.startswith("MONITOR "):
        return tool_use("Monitor", {"command": command.removeprefix("MONITOR "), "description": "Test watch", "timeout_ms": 60000})
    background = {"run_in_background": True} if command.startswith("BG ") else {}
    return tool_use("Bash", {"command": command.removeprefix("BG ").replace("LONG", "x" * 2500), "description": "Test command", **background})


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        if not self.path.startswith("/v1/messages") or "count_tokens" in self.path:
            return self.reply("application/json", b'{"input_tokens": 1}')
        # A request without tools isn't the conversation: Claude Code wants a session title, say.
        blocks = answer(body["messages"]) if body.get("tools") else [{"type": "text", "text": "ok"}]
        message = {
            "id": f"msg_{next(ids)}", "type": "message", "role": "assistant", "model": body["model"], "content": [],
            "stop_reason": None, "stop_sequence": None, "usage": {"input_tokens": 1, "output_tokens": 1},
        }
        stop = "tool_use" if blocks[0]["type"] == "tool_use" else "end_turn"
        if not body.get("stream"):
            message.update(content=blocks, stop_reason=stop)
            return self.reply("application/json", json.dumps(message).encode())
        events = [{"type": "message_start", "message": message}]
        for i, block in enumerate(blocks):
            if block["type"] == "tool_use":
                start, delta = {**block, "input": {}}, {"type": "input_json_delta", "partial_json": json.dumps(block["input"])}
            else:
                start, delta = {**block, "text": ""}, {"type": "text_delta", "text": block["text"]}
            events += [
                {"type": "content_block_start", "index": i, "content_block": start},
                {"type": "content_block_delta", "index": i, "delta": delta},
                {"type": "content_block_stop", "index": i},
            ]
        events += [
            {"type": "message_delta", "delta": {"stop_reason": stop, "stop_sequence": None}, "usage": {"output_tokens": 1}},
            {"type": "message_stop"},
        ]
        self.reply("text/event-stream", "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events).encode())

    def do_GET(self):
        self.reply("application/json", b"{}")

    def reply(self, kind, data):
        self.send_response(200)
        self.send_header("content-type", kind)
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass

