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
server = 0
LISTENER = "doorman-*/doorman/*/listener.pid"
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
    return as_tester(["tmux", "-L", f"t{server}", *args]).stdout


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


def start(shell="bash", columns=200, runtime=RUNTIME, plugin=HOME / "doorman", allow=("Bash", "Monitor"), classic=False, **options):
    """A fresh Claude Code session; `options` are doorman's own."""
    global last_question, server
    stop()
    # A new server each time: one still shutting down would refuse the session.
    server += 1
    for old in [*Path("/tmp").glob("doorman-*"), Path(RUNTIME) / "doorman"]:
        shutil.rmtree(old, ignore_errors=True)
    last_question = 0
    api.results.clear()
    api.reminders.clear()
    settings = {
        # Auto mode needs its server-side check, which the stand-in API doesn't have.
        "permissions": {"allow": list(allow), "defaultMode": "default", "disableAutoMode": "disable"},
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
        # The renderer Claude Code falls back to, which wraps a long line in a pane.
        **({"CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN": "1"} if classic else {}),
    }
    command = ["env", *(f"{name}={value}" for name, value in environment.items())]
    command += [str(HOME / ".local/bin/claude"), "--plugin-dir", str(plugin), "--debug-file", str(HOME / "debug.log")]
    tmux("new-session", "-d", "-s", "t", "-x", str(columns), "-y", "50", *command)
    see("for shortcuts")
    # A `!` sudo typed in the moment before doorman is up goes to the real one (spec § Security model).
    wait(lambda: [*Path("/tmp").glob(LISTENER), *Path(RUNTIME).glob("doorman/*/listener.pid")], "doorman's listener")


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


def reminder():
    """What Claude read beside the result just checked."""
    return wait(lambda: api.reminders, "reminder").pop(0)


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
    if "Nothing is cached: each new sudo command asks them again" not in reminder():
        raise Failed("Claude wasn't told how doorman works")


def remembered():
    approve_and_type()
    ask("sudo whoami")
    question("Password: remembered.")
    approve()
    result("root")
    if "Nothing is cached" in reminder():
        raise Failed("Claude was told twice")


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
    result("the password was wrong twice", without=["uid=0"])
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
    result("doorman: the user denied this sudo", without=["uid=0"])


def denied_unseen():
    """A refusal the command hides reaches Claude beside the result."""
    start()
    ask("sudo id 2>/dev/null; echo $((40 + 2))")
    question()
    deny()
    result("42", without=["doorman"])
    if "doorman: the user denied this sudo" not in reminder():
        raise Failed("Claude wasn't told of the refusal")


def without_the_shim():
    start()
    ask("/usr/bin/sudo id")
    result("erminal is required to", without=["uid=0"])
    if "That sudo didn't go through doorman" not in reminder():
        raise Failed("Claude wasn't told that it skipped doorman")


def denied_at_password():
    """That covers the rest of the run too."""
    start()
    ask("sudo id; sudo whoami")
    question()
    approve()
    see("sudo needs your password")
    # From the empty field: past Approve to Deny.
    keys("Tab", "Tab", "Enter")
    result("cancelled at the password prompt, so it was stopped", "for another sudo in this command, so this one was not run either", without=["uid=0", "root\n"])


def password_timeout():
    start(timeoutSeconds=5)
    ask("sudo id")
    question()
    approve()
    see("sudo needs your password")
    result("the password for this sudo wasn't typed in time", without=["uid=0"])


def approval_timeout():
    start(timeoutSeconds=5)
    ask("sudo id")
    question()
    result("doorman: nobody answered the approval question in time", without=["uid=0"])
    wait(lambda: "Run as root?" not in screen(), "end of the dialog")


def listener_file():
    return next(iter([*Path("/tmp").glob(LISTENER), *Path(RUNTIME).glob("doorman/*/listener.pid")]))


def reload():
    """Changes an option, for which Claude Code reloads doorman, and waits for the new listener."""
    pidfile = listener_file()
    before = pidfile.read_text().strip()
    path = HOME / ".claude/settings.json"
    settings = json.loads(path.read_text())
    options = settings["pluginConfigs"]["doorman"]["options"]
    options["timeoutSeconds"] = options.get("timeoutSeconds", 90) + 1
    path.write_text(json.dumps(settings))
    wait(lambda: pidfile.read_text().strip() not in ("", before), "reload of doorman")


def refused_by_reload(out):
    """The sudo that waited while doorman reloaded has just been refused, with a note that says why."""
    wait(lambda: "ended" in out.read_text(), "end of the waiting sudo", 5)
    if "doorman reloaded while it waited" not in out.read_text() or "uid=0" in out.read_text():
        raise Failed(f"the waiting sudo got {out.read_text()!r}")


def reloaded():
    """A reload with a dialog up: Claude Code closes it, its sudo is refused at once, and no later request takes its number."""
    sudoers("NOPASSWD: ALL")
    out = HOME / "work/waiting"
    # Without XDG_RUNTIME_DIR, the reloaded doorman has to find its directory in /tmp again.
    for runtime in (RUNTIME, None):
        start(runtime=runtime)
        ask(f"BG sudo id >{out} 2>&1; echo ended >>{out}")
        result("running in background")
        question("$ sudo id")
        reload()
        refused_by_reload(out)
        wait(lambda: "Run as root?" not in screen(), "end of the dialog")
        ask("sudo whoami")
        # Fails on a number seen before.
        question("$ sudo whoami")
        approve()
        result("root")


def reloaded_at_password():
    """A reload while sudo waits for its password stops that sudo, and pam_faillock counts nothing."""
    use_faillock()
    out = HOME / "work/waiting"
    start()
    ask(f"BG sudo id >{out} 2>&1; echo ended >>{out}")
    result("running in background")
    question()
    approve()
    see("sudo needs your password")
    reload()
    refused_by_reload(out)
    wait(lambda: not sudo_runs(), "end of sudo")
    expect_failures(0)


def sudo_during_reload():
    """A sudo that comes after the old listener has gone and before the new one is up is asked about as ever."""
    sudoers("NOPASSWD: ALL")
    out = HOME / "work/during"
    script = 'old=$(cat "$DOORMAN_DIR/listener.pid")\ntouch during.ready\nwhile kill -0 "$old" 2>/dev/null; do sleep 0.01; done\nsudo whoami\n'
    (HOME / "work/during.sh").write_text(script)
    start()
    ask(f"BG sh during.sh >{out} 2>&1; echo ended >>{out}")
    wait((HOME / "work/during.ready").exists, "start of the script")
    reload()
    pane_question("$ sudo whoami")
    pane_approve()
    wait(lambda: "ended" in out.read_text(), "end of the sudo")
    if out.read_text() != "root\nended\n":
        raise Failed(f"that sudo got {out.read_text()!r}")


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
    see("sudo needs your password")
    see("press Enter")
    keys("Enter")
    password(PASSWORD)
    result("uid=0")


def narrow_terminal_draft():
    """Text in the prompt: Enter still sends it. Stashed with Ctrl+S, it comes back after."""
    start(columns=100, rememberMinutes=0)
    ask("sudo id")
    question()
    approve()
    see("press Enter")
    type_text("sent while sudo waits")
    see("Ctrl+S to stash text, then Enter")
    keys("Enter")
    see("Queued")
    if "⏎ approve" in screen():
        raise Failed("Enter opened the pane")
    see("press Enter")
    type_text("kept for later")
    see("Ctrl+S to stash text, then Enter")
    keys("C-s")
    see("press Enter")
    keys("Enter")
    password(PASSWORD)
    result("uid=0")
    keys("C-s")
    see("❯ kept for later")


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
    result("Too many wrong passwords have locked sudo", without=["uid=0"])
    ask("sudo id")
    question("Locked by pam_faillock")
    approve()
    result("Too many wrong passwords have locked sudo", without=["uid=0"])
    expect_failures(3)


def timeouts_cost_no_strike():
    use_faillock()
    start(timeoutSeconds=3)
    ask("sudo id")
    question()
    approve()
    see("sudo needs your password")
    result("the password for this sudo wasn't typed in time")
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


def background():
    """A sudo in the background is matched, asked about and approved after its Bash call has answered."""
    start()
    ask("BG sudo id >/dev/null && echo $((6 * 7)) >ran")
    result("running in background")
    question("Claude ran: sudo id >/dev/null && echo $((6 * 7)) >ran")
    approve()
    password(PASSWORD)
    wait(lambda: (HOME / "work/ran").exists(), "end of the background command")


def background_denied():
    """A deny covers the run there too, and the finished call doesn't make the next one ambiguous."""
    command = "sudo id >$HOME/work/denied; sudo whoami; echo ended >$HOME/work/ended"
    ended = HOME / "work/ended"
    start()
    ask(f"BG {command}")
    result("running in background")
    question(f"Claude ran: {command}")
    deny()
    wait(ended.exists, "end of the background command")
    ask(command)
    question(f"Claude ran: {command}")
    if "identical" in screen():
        raise Failed("the finished call still counts")
    deny()
    result("the user denied this sudo")


def moved_to_background():
    """Ctrl+B while the command runs, before its sudo."""
    start()
    ask("sleep 4; sudo id")
    see("$ sleep 4; sudo id")
    keys("C-b")
    result("backgrounded by user")
    question("Claude ran: sleep 4; sudo id")
    deny()


def subagent_background():
    """With allowSubagents off, a subagent's sudo is refused, in the background too."""
    out = HOME / "work/subagent"
    for prefix in ("", "BG ", "MONITOR "):
        out.unlink(missing_ok=True)
        start()
        ask(f"AGENT {prefix}sudo id >$HOME/work/subagent 2>&1; echo ended >>$HOME/work/subagent")
        wait(lambda: out.exists() and "ended" in out.read_text(), "end of the subagent's command")
        if "subagents can't use sudo here" not in out.read_text():
            raise Failed(f"the subagent got {out.read_text()!r}")
        if "Run as root?" in screen():
            raise Failed("the subagent's sudo was asked about")


def long_command():
    """A long Bash command is cut in the question. A sudo too long to show is refused, not asked."""
    start(classic=True)
    ask("echo LONG >/dev/null && sudo id")
    question("$ sudo id", "more characters")
    approve()
    password(PASSWORD)
    result("uid=0")
    ask("sudo echo LONG")
    result("too long to show the user", "to a file first", without=["denied"])


def monitor():
    """The Monitor tool's sudo is asked about like a background Bash call's."""
    start()
    ask("MONITOR sudo id >/dev/null && echo $((6 * 7)) >watched")
    result("Monitor started")
    question("Claude ran: sudo id >/dev/null && echo $((6 * 7)) >watched")
    approve()
    password(PASSWORD)
    wait(lambda: (HOME / "work/watched").exists(), "end of the watched command")


def symlinked_plugin():
    link = HOME / "link"
    link.symlink_to(HOME / "doorman")
    start(plugin=link)
    ask("sudo id")
    question()
    approve()
    password(PASSWORD)
    result("uid=0")


def sudo_function():
    """A shell function named sudo skips the shim. `env sudo` reaches it, which must not arm D21."""
    sudoers("NOPASSWD: ALL")
    profile = HOME / ".zshrc"
    profile.write_text('sudo() { /usr/bin/sudo "$@"; }\n')
    try:
        start(shell="zsh", allow=["Bash(env:*)"])
        ask("env sudo true")
        question("$ sudo true")
        approve()
        result()
        ask("sudo id")
        see("Do you want to proceed?")
        keys("Escape")
    finally:
        profile.unlink()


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
    result("the password was wrong twice")
    expect_failures(2)


def expect_failures(count):
    if failures() != count:
        raise Failed(f"faillock lists {failures()} failures, not {count}")


def typed(command):
    """Runs a `!` command, as the person would."""
    see("for shortcuts")
    keys("!")
    see("for shell mode")
    type_text(command)
    see(command)
    keys("Enter")


def pane_question(*texts):
    """Waits for the approval the pane asks for a `!` command, which no dialog may ask too."""
    for text in ("Run as root? · ", "expected if you just ran it with !", "[ Deny ] [ Approve ]", *texts):
        see(text)
    if "Type something else" in screen():
        raise Failed("the dialog asks too")
    # A press as the pane opens is ignored.
    time.sleep(1)


def pane_approve():
    # From Deny, where the focus starts.
    keys("Right")
    time.sleep(0.3)
    keys("Enter")


def shell_command():
    """The person's own `! sudo` is approved in the pane, and Claude's own is asked about in the dialog as ever."""
    start()
    typed("sudo id")
    pane_question("$ sudo id")
    pane_approve()
    password(PASSWORD)
    see("uid=0")
    ask("sudo id")
    question()
    deny()


def shell_command_denied():
    """A stray Enter lands on Deny, where Left stays. So nothing runs."""
    start()
    typed("sudo id")
    pane_question()
    for key in ("Left", "Right", "Right", "Left", "Left"):
        keys(key)
        time.sleep(0.3)
    # Not Claude Code's agents screen, which Left opens from the prompt.
    see("[ Deny ] [ Approve ]")
    keys("Enter")
    see("doorman: the user denied this sudo, so it was not run.")
    if "uid=0" in screen():
        raise Failed("it ran")


def shell_command_expanded():
    """What the shell made of ~ and *, and a sudo inside a script, are asked about as sudo got them."""
    sudoers("NOPASSWD: ALL")
    (HOME / "work/hidden.sh").write_text("sudo echo from the script\n")
    start()
    typed("sudo ls -d ~/w*")
    pane_question("$ sudo ls -d /home/tester/work")
    pane_approve()
    see("⎿  /home/tester/work")
    typed("sh hidden.sh")
    pane_question("$ sudo echo from the script")
    pane_approve()
    see("⎿  from the script")


def shell_command_narrow():
    start(columns=100)
    typed("sudo id")
    see("sudo needs your approval")
    see("press Enter")
    keys("Enter")
    pane_question("$ sudo id")
    pane_approve()
    # The pane is still open, so the password follows with no key in between.
    see("sudo needs your password")
    see("⏎ approve")
    # In the field, Left moves the cursor.
    type_text(PASSWORD[:-2] + PASSWORD[-1])
    time.sleep(0.5)
    keys("Left")
    type_text(PASSWORD[-2])
    time.sleep(0.5)
    keys("Enter")
    see("uid=0")


def shell_command_interrupted():
    """Esc returns the keys, and again ends a `!` command, its request with it: at the approval, and at the password for no strike."""
    use_faillock()
    start()
    for has_approved in (False, True):
        typed("sudo id")
        pane_question()
        if has_approved:
            pane_approve()
            see("⏎ approve")
        keys("Escape")
        see("Press ctrl+x then Tab")
        keys("Escape")
        wait(lambda: "[ Deny ]" not in screen(), "the pane closing")
        wait(lambda: not sudo_runs(), "end of sudo")
        # The command returns to the prompt.
        see("! sudo id")
        keys("C-u")
        keys("Escape")
    expect_failures(0)


SCENARIOS = [
    approve_and_type, remembered, wrong_then_right, wrong_twice, denied, denied_unseen, without_the_shim, denied_at_password, password_timeout, approval_timeout,
    reloaded, reloaded_at_password, sudo_during_reload, nopasswd, two_sudos, parallel_calls, zsh, no_runtime_dir, narrow_terminal, narrow_terminal_draft,
    shell_command, shell_command_denied, shell_command_expanded, shell_command_narrow, shell_command_interrupted, monitor, background, background_denied, moved_to_background, subagent_background, long_command, symlinked_plugin, sudo_function,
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
