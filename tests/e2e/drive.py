"""Drives the real Claude Code with doorman loaded, in tmux, inside a container that
run.sh prepared. Runs as root, only to set up sudo and PAM; Claude Code runs as `tester`.
The passwords come in the environment, so that no file but a leak holds them."""

import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
from http.server import ThreadingHTTPServer
from pathlib import Path

import api

PASSWORD = os.environ.pop("DOORMAN_TEST_PASSWORD")
WRONG = os.environ.pop("DOORMAN_TEST_WRONG")
HOME = Path("/home/tester")
RUNTIME = "/run/user/tester"
FAILLOCK_PAM = """\
auth required pam_faillock.so preauth
auth [success=1 default=bad] pam_unix.so
auth [default=die] pam_faillock.so authfail
auth sufficient pam_faillock.so authsucc
account required pam_unix.so
"""


class Failed(Exception):
    pass


def as_tester(argv, **extra):
    environment = {"HOME": str(HOME), "PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "TERM": "xterm-256color", "LANG": "C.UTF-8", **extra}
    return subprocess.run(argv, user="tester", group="tester", extra_groups=[], cwd=HOME / "work", env=environment, text=True, capture_output=True)


def tmux(*args):
    return as_tester(["tmux", *args]).stdout


def screen():
    return tmux("capture-pane", "-pt", "t")


def squash(text):
    return re.sub(r"\s+", "", text)


def wait(condition, what, seconds=20):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        value = condition()
        if value:
            return value
        time.sleep(0.1)
    raise Failed(f"no {what} after {seconds} s")


def see(text, seconds=20):
    wait(lambda: squash(text) in squash(screen()), repr(text), seconds)


def keys(*names):
    tmux("send-keys", "-t", "t", *names)


def type_text(text):
    tmux("send-keys", "-t", "t", "-l", "--", text)


def start(shell="bash", columns=200, runtime=RUNTIME, **options):
    """A fresh Claude Code session; `options` are doorman's own."""
    global last_question
    stop()
    last_question = 0
    api.results.clear()
    settings = {
        # Auto mode needs its server-side check, which the stand-in API doesn't have.
        "permissions": {"allow": ["Bash"], "defaultMode": "default", "disableAutoMode": "disable"},
        "pluginConfigs": {"doorman": {"options": options}},
    }
    (HOME / ".claude/settings.json").write_text(json.dumps(settings))
    environment = {
        "SHELL": f"/bin/{shell}",
        "ANTHROPIC_BASE_URL": f"http://127.0.0.1:{api.PORT}",
        "ANTHROPIC_API_KEY": "dummy",
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
        "DISABLE_AUTOUPDATER": "1",
        **({"XDG_RUNTIME_DIR": runtime} if runtime else {}),
    }
    command = ["env", *(f"{name}={value}" for name, value in environment.items())]
    command += [str(HOME / ".local/bin/claude"), "--plugin-dir", str(HOME / "doorman"), "--debug-file", str(HOME / "debug.log")]
    tmux("new-session", "-d", "-s", "t", "-x", str(columns), "-y", "50", *command)
    see("for shortcuts")


def stop():
    tmux("kill-server")


def ask(command):
    see("for shortcuts")
    type_text(f"RUN: {command}")
    see(f"RUN: {command}")
    keys("Enter")


def question(*texts):
    """Waits for the next approval question and checks what it says."""
    global last_question

    def newer():
        found = re.search(r"Run as root\? \(#(\d+)", screen())
        return found and int(found[1]) > last_question and int(found[1])

    last_question = wait(newer, "new approval question")
    shown = squash(screen())
    for text in texts:
        if squash(text) not in shown:
            raise Failed(f"the question doesn't say {text!r}")
    if squash("Not matched to a Bash command") in shown:
        raise Failed("the sudo wasn't matched to its Bash call")


def choose(option):
    # A key right after the dialog appears can be ignored, so press until it has gone.
    def is_gone():
        if "Run as root?" not in screen():
            return True
        keys(option)
        time.sleep(0.5)

    wait(is_gone, "answer taken by the dialog")


def deny():
    choose("1")


def approve():
    choose("2")


def password(text, title="sudo needs your password"):
    see(title)
    see("⏎ approve")
    type_text(text)
    # One braille cell per character: the whole password has arrived.
    wait(lambda: len(re.findall("[\u2801-\u28ff]", screen())) >= len(text), "masked password")
    keys("Enter")


def result(*texts, without=()):
    """Waits for the Bash results Claude gets and checks them."""
    got = wait(lambda: api.results and api.results.pop(0), "Bash result", 30)
    for text in texts:
        if text not in got:
            raise Failed(f"Claude got {got!r}, without {text!r}")
    for text in without:
        if text in got:
            raise Failed(f"Claude got {got!r}, with {text!r}")


def failures():
    """The valid rows pam_faillock holds for tester."""
    listed = subprocess.run(["faillock", "--user", "tester"], capture_output=True, text=True).stdout
    return len(re.findall(r"V\s*$", listed, re.M))


def sudoers(rule):
    Path("/etc/sudoers.d/tester").write_text(f"tester ALL=(ALL:ALL) {rule}\n")


def approve_and_type():
    start()
    ask("sudo id")
    question("$ sudo id", "Password, if sudo asks")
    approve()
    password(PASSWORD)
    result("uid=0")


def remembered():
    approve_and_type()
    ask("sudo whoami")
    question("Password: remembered.")
    approve()
    result("root")


def wrong_then_right():
    start()
    ask("sudo id")
    question()
    approve()
    password(WRONG)
    password(PASSWORD, "Wrong password: one more try")
    result("uid=0")


def wrong_twice():
    start()
    ask("sudo id")
    question()
    approve()
    password(WRONG)
    password(WRONG, "Wrong password: one more try")
    result("wrong password twice", without=["uid=0"])
    # The second wrong one is forgotten too: the next sudo asks.
    ask("sudo whoami")
    question("Password, if sudo asks")
    approve()
    password(PASSWORD)
    result("root")


def denied():
    start()
    ask("sudo id")
    question()
    deny()
    result("doorman: denied by user", without=["uid=0"])


def denied_at_password():
    start()
    ask("sudo id")
    question()
    approve()
    see("sudo needs your password")
    # From the empty field: past Approve to Deny.
    keys("Tab", "Tab", "Enter")
    result("doorman: denied by user", without=["uid=0"])


def password_timeout():
    start(timeoutSeconds=5)
    ask("sudo id")
    question()
    approve()
    see("sudo needs your password")
    result("doorman: password prompt timed out", without=["uid=0"])


def approval_timeout():
    start(timeoutSeconds=5)
    ask("sudo id")
    question()
    result("doorman: approval timed out", without=["uid=0"])
    see("This request has ended")


def nopasswd():
    sudoers("NOPASSWD: ALL")
    start()
    ask("sudo id")
    question()
    approve()
    result("uid=0")


def two_sudos():
    start()
    ask("sudo id && sudo whoami")
    question("Covers: sudo id · sudo whoami")
    approve()
    password(PASSWORD)
    result("uid=0", "root")


def parallel_calls():
    start()
    ask("sudo id ;; sudo whoami")
    question()
    approve()
    password(PASSWORD)
    question("Password: remembered.")
    approve()
    result("uid=0", "root")


def zsh():
    start(shell="zsh")
    ask("echo 'zsh 'v$ZSH_VERSION && sudo id")
    question("Claude ran: echo 'zsh 'v$ZSH_VERSION && sudo id")
    approve()
    password(PASSWORD)
    result("zsh v5", "uid=0")


def no_runtime_dir():
    """XDG_RUNTIME_DIR is unset, or names a directory that isn't there."""
    for runtime in (None, "/run/user/missing"):
        start(runtime=runtime)
        ask("sudo id")
        question()
        approve()
        password(PASSWORD)
        result("uid=0")


def narrow_terminal():
    start(columns=100)
    ask("sudo id")
    question()
    approve()
    see("press 1")
    keys("1")
    password(PASSWORD)
    result("uid=0")


def last_try():
    use_faillock()
    wrong_twice_strikes()
    # Doorman offers the last try with a warning; the right password clears the count.
    ask("sudo id")
    question()
    approve()
    see("Last try: a wrong password locks sudo.")
    password(PASSWORD)
    result("uid=0")
    expect_failures(0)


def locked_account():
    use_faillock()
    wrong_twice_strikes()
    # The user locks the account under the warning; doorman then says so.
    ask("sudo id")
    question()
    approve()
    see("Last try: a wrong password locks sudo.")
    password(WRONG)
    result("your account is locked by pam_faillock", without=["uid=0"])
    ask("sudo id")
    question("Locked by pam_faillock")
    approve()
    result("your account is locked by pam_faillock", without=["uid=0"])
    expect_failures(3)


def timeouts_cost_no_strike():
    use_faillock()
    start(timeoutSeconds=3)
    ask("sudo id")
    question()
    approve()
    see("sudo needs your password")
    result("doorman: password prompt timed out")
    expect_failures(0)


def interrupted():
    """Esc while the password prompt waits: sudo ends, and pam_faillock counts nothing."""
    use_faillock()
    start()
    ask("sudo id")
    question()
    approve()
    see("sudo needs your password")
    tmux("send-keys", "-t", "t", "C-x")
    keys("Tab", "Escape")
    wait(lambda: not sudo_runs(), "end of sudo")
    expect_failures(0)


def session_closed():
    """The terminal goes while the password prompt waits."""
    use_faillock()
    start()
    ask("sudo id")
    question()
    approve()
    see("sudo needs your password")
    stop()
    wait(lambda: not sudo_runs(), "end of sudo")
    expect_failures(0)


def sudo_runs():
    names = (Path(f"/proc/{pid}/comm") for pid in os.listdir("/proc") if pid.isdigit())
    return any(name.exists() and name.read_text() == "sudo\n" for name in names)


def use_faillock():
    Path("/etc/pam.d/sudo").write_text(FAILLOCK_PAM)


def wrong_twice_strikes():
    start()
    ask("sudo id")
    question()
    approve()
    password(WRONG)
    password(WRONG, "Wrong password: one more try")
    result("wrong password twice")
    expect_failures(2)


def expect_failures(count):
    if failures() != count:
        raise Failed(f"faillock lists {failures()} failures, not {count}")


SCENARIOS = [
    approve_and_type, remembered, wrong_then_right, wrong_twice, denied, denied_at_password, password_timeout, approval_timeout,
    nopasswd, two_sudos, parallel_calls, zsh, no_runtime_dir, narrow_terminal,
    last_try, locked_account, timeouts_cost_no_strike, interrupted, session_closed,
]  # fmt: skip


def run_scripts():
    """The tests of bin/: with a fake sudo, then with the real one."""
    sudoers("ALL, NOPASSWD: /usr/local/bin/passwordless")
    command = Path("/usr/local/bin/passwordless")
    command.write_text('#!/bin/sh\necho "ran as $(id -u)"\n')
    command.chmod(0o755)
    tests = HOME / "doorman/tests"
    fake = as_tester(["sh", str(tests / "shell/run.sh")])
    print("pass tests/shell/run.sh" if fake.returncode == 0 else f"FAIL tests/shell/run.sh\n{fake.stdout}{fake.stderr}", flush=True)
    real = as_tester(["sh", str(tests / "e2e/real-sudo.sh")], DOORMAN_TEST_PASSWORD=PASSWORD, DOORMAN_TEST_WRONG=WRONG)
    print(real.stdout + real.stderr, end="", flush=True)


def prepare():
    subprocess.run(["chpasswd"], input=f"tester:{PASSWORD}", text=True, check=True, capture_output=True)
    for directory in (HOME / "work", Path(RUNTIME)):
        directory.mkdir(parents=True, exist_ok=True)
        shutil.chown(directory, "tester", "tester")
    Path(RUNTIME).chmod(0o700)
    path = HOME / ".claude.json"
    config = json.loads(path.read_text())
    config["hasCompletedOnboarding"] = True
    config["customApiKeyResponses"] = {"approved": ["dummy"], "rejected": []}
    config["projects"] = {str(HOME / "work"): {"hasTrustDialogAccepted": True}}
    path.write_text(json.dumps(config))
    threading.Thread(target=ThreadingHTTPServer(("127.0.0.1", api.PORT), api.Handler).serve_forever, daemon=True).start()


def main(names):
    prepare()
    pam = Path("/etc/pam.d/sudo")
    original_pam = pam.read_text() if pam.exists() else None
    if not names:
        run_scripts()
    for scenario in SCENARIOS:
        if names and scenario.__name__ not in names:
            continue
        stop()
        sudoers("ALL")
        pam.unlink(missing_ok=True) if original_pam is None else pam.write_text(original_pam)
        subprocess.run(["faillock", "--user", "tester", "--reset"], capture_output=True)
        began = time.monotonic()
        try:
            scenario()
            print(f"pass {scenario.__name__} ({time.monotonic() - began:.0f} s)", flush=True)
        except Failed as reason:
            print(f"FAIL {scenario.__name__}: {reason}\n{screen().strip()}", flush=True)
    stop()


if __name__ == "__main__":
    main(sys.argv[1:])
