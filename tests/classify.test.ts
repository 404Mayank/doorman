import { describe, expect, test } from 'claude-code/testing'

import { classify } from '../hooks/classify'

const kinds = (command: string) => classify(command).found.map(one => one.kind)

describe('reads simple command lines with certainty', () => {
  const cases: [string, string[]][] = [
    ['sudo true', ['sudo']],
    ['/usr/bin/sudo true', ['sudo']],
    ['sudoedit /etc/hosts', ['sudoedit']],
    ['sudo -n true', ['sudo']],
    ['make && sudo make install', ['sudo']],
    ['ls | sudo tee /etc/x', ['sudo']],
    ['cd /tmp; sudo rm x', ['sudo']],
    ['FOO=1 sudo a', ['sudo']],
    ["sudo tee /etc/x <<'EOF'\nsudo su doas\nEOF", ['sudo']],
    ['sudo a\nsudo b', ['sudo', 'sudo']],
    ['su -', ['su']],
    ['su --version', ['su']],
    ['pkexec true', ['pkexec']],
    ['run0 --version', ['run0']],
    ['doas true', ['doas']],
    ['make 2>&1 | tail -5 && sudo make install >/dev/null', ['sudo']],
  ]
  for (const [command, expected] of cases) {
    test(JSON.stringify(command), () => {
      const result = classify(command)
      expect(result.isStrict).toBe(true)
      expect(kinds(command)).toEqual(expected)
    })
  }
})

describe('mentions in arguments find nothing', () => {
  const cases = [
    'echo sudo',
    'echo "sudo rm -rf /"',
    "git commit -m 'use sudo here'",
    'git commit --dry-run -m "sudo"',
    'ls /usr/bin/su',
    'grep -w su file',
    'command -v sudo',
    'command -p -v su',
    'which sudo',
    'man sudo',
    'sudoku --solve',
    'pseudo sudo',
    'env FOO=1 sudo a',
    'nohup sudo a',
    // The script runs, but a sudo in it reaches the shim at run time.
    'bash -c "sudo a"',
  ]
  for (const command of cases) {
    test(JSON.stringify(command), () => {
      const result = classify(command)
      expect(result.isStrict).toBe(true)
      expect(result.found).toEqual([])
    })
  }
})

describe('anything outside the grammar is not strict and finds nothing', () => {
  const cases = [
    // Claude's usual commit-message form, with a body that mentions su and sudo.
    "git commit -m \"$(cat <<'EOF'\nDon't let Claude call `su` or `sudo`\nEOF\n)\"",
    'msg=$(cat <<\'EOF\'\nSteps:\n1) su is denied\nEOF\n)',
    'case "$tool" in\n  doas) echo a;;\n  sudo) echo b;;\nesac',
    '[[ $x =~ ^(su|doas)$ ]] && echo y',
    'ls -l /usr/bin/(su|doas|sudo)',
    'X=$(sudo y)',
    'echo "$(sudo x)"',
    'echo `sudo x`',
    'diff <(sudo cat /etc/a) b',
    '(cd /tmp; sudo rm x)',
    '{ sudo a; }',
    'if true; then sudo a; fi',
    'sudo $X',
    'sudo rm /tmp/*.log',
    '\\sudo a',
    '=sudo x',
    'echo hi # sudo a',
    'cat <<EOF\n$(sudo id)\nEOF',
    "sudo 'a",
    'sudo "a',
    "sudo tee x <<'EOF'\nno end",
    'sudo a &&',
    'sudo a && && sudo b',
    '$CMD -i',
    // zsh's =cmd expansion still fires after an empty quote: sudo would get /usr/bin/bash.
    "sudo a ''=bash",
    'sudo ""=sh',
    "sudo -u root ''=python3 -c x",
    // Empty commands: bash refuses them and runs nothing.
    '; su',
    'su && ; echo M',
    'sudo a && ; sudo b',
    'sudo a | ; sudo b',
    'sudo a ; ; sudo b',
    // Redirects run together: zsh refuses them and runs nothing.
    'sudo a 2>&1>/dev/null',
    'su 2>&1>/dev/null',
    'sudo a >&2>&1',
    // zsh precommand modifiers.
    'nocorrect su',
    'noglob sudo a',
    '- su',
  ]
  for (const command of cases) {
    test(JSON.stringify(command), () => {
      const result = classify(command)
      expect(result.isStrict).toBe(false)
      expect(result.found).toEqual([])
      expect(result.isSudoOnly).toBe(false)
    })
  }
})

describe('records the words sudo receives', () => {
  test('after quote removal', () => {
    expect(classify("sudo -u root tee '/etc/x y' \"z w\"").found[0]?.words).toEqual([
      'sudo',
      '-u',
      'root',
      'tee',
      '/etc/x y',
      'z w',
    ])
  })
})

describe('sudo-only (D21) is narrow', () => {
  const yes = [
    'sudo pacman -S foo',
    'sudo a && sudo b',
    'sudo a; sudo b',
    'sudo a | sudo b',
    'sudo a || sudo b',
    'sudo a;',
    'sudo -n true',
    'sudo -u root true',
    "sudo tee /etc/x <<'EOF'\nline $(not run)\nEOF",
    'sudo tee /etc/x <<-"EOF"\n\tline\n\tEOF',
    "sudo tee /etc/x <<< 'line'",
    'sudo systemctl restart x 2>&1',
    'sudo apt install x >/dev/null 2>&1',
    "sudo tee /etc/x <<'EOF' && sudo b\nbody\nEOF",
    'sudo --user root true',
    'sudo --user=root true',
    'sudo --non-interactive true',
    'sudo --non true',
    'sudo -uroot true',
    'sudo kill %1',
    'sudo a &>>/dev/null',
  ]
  for (const command of yes) {
    test(`yes: ${JSON.stringify(command)}`, () => {
      expect(classify(command).isSudoOnly).toBe(true)
    })
  }

  const no = [
    '/usr/bin/sudo systemctl start tailscaled',
    './sudo x',
    'LD_PRELOAD=x sudo y',
    'PATH=/tmp:$PATH sudo x',
    'sudo true > ~/.bashrc',
    'sudo cat /etc/shadow > out',
    'sudo cat /etc/shadow >> out',
    'sudoedit /etc/x',
    'make && sudo make install',
    'sudo a | grep x',
    'env sudo a',
    'sudo a & sudo b',
    'sudo a |& sudo b',
    'echo hi',
    '',
    "sudo tee x <<'EOF'\nl\nEOF\necho hi",
    'sudo tee x <<EOF\nl\nEOF',
    // Each of these ran a payload in real zsh or bash while the old tokenizer called it sudo-only.
    "> ./f <<'EOF'\nPWNED\nEOF\nsudo true",
    'sudo true; > ~/.zshenv',
    'sudo true && 2>/tmp/x',
    '< /etc/passwd; sudo true',
    '{ sudo true; } > ./f',
    '(sudo true) > ./f',
    'sudo true <<< $(( $(echo PWNED) ))',
    'sudo true <<< ${x:-$(echo PWNED)}',
    '(( $(echo PWNED) )); sudo true',
    'sudo tee f <<EOF\n$((echo PWNED) )\nEOF',
    'sudo tee f <<$X\n$(echo PWNED)\n\nsudo b',
    'sudo true <<$"EOF"\nEOF\necho PWNED\n$EOF',
    '{ sudo true } always { echo PWNED }',
    "sudo ls /(#qe:'echo PWNED':)",
    'sudo ls /(#q); echo PWNED',
    'sudo ls /usr/bin/(sudo)#; echo PWNED',
    // Root shells and interpreters get the classifier too.
    'sudo -s',
    'sudo -i',
    'sudo -iu root',
    'sudo -e /etc/x',
    'sudo --login',
    'sudo --shell',
    'sudo bash -c x',
    'sudo -u root sh',
    'sudo -- bash',
    'sudo /bin/zsh',
    'sudo su -',
    'sudo python3 -c x',
    'sudo perl -e x',
    'sudo env FOO=1 bash',
    'sudo nohup bash',
    'sudo -h bash',
    'sudo find / -exec sh {} +',
    // sudo takes any unambiguous long-option prefix (verified: `sudo --vers` prints the version).
    'sudo --sh',
    'sudo --log',
    'sudo --ed /etc/x',
    'sudo --us root -s',
    'sudo --user=root --shell',
    'sudo --host bash',
    'sudo -u bash ls',
    'sudo --pre x',
    'sudo --nonsense x',
    'sudo -E make install',
    'sudo --preserve-env=PATH make install',
    'sudo -uroot -Es',
    // sudo reads VAR=value words before the command and keeps parsing options (src/parse_args.c).
    'sudo A=1 -s',
    'sudo A=1 --shell',
    'sudo -u root A=1 -i',
    'sudo A=1 -E make',
    'sudo LD_PRELOAD=/tmp/x.so true',
    // -h and --host take the next word as a host, so a -s after them still applies.
    'sudo -h archbtw -s',
    'sudo --host archbtw -s',
    'sudo --ho archbtw --login',
    // Options compiled out on Linux but still in sudo's option table.
    'sudo -a x -s',
    'sudo -c x -s',
    'sudo --no true',
    'sudo --a true',
    // Tools that start a shell with no shell word.
    'sudo chroot /mnt',
    'sudo systemd-run --shell',
    'sudo machinectl shell',
    'sudo script',
    'sudo runuser -u x',
    'sudo rbash',
  ]
  for (const command of no) {
    test(`no: ${JSON.stringify(command)}`, () => {
      expect(classify(command).isSudoOnly).toBe(false)
    })
  }
})

describe('redirects outside the harmless set are not strict', () => {
  for (const command of ['sudo a 2>&1x', 'sudo a >&-', 'sudo a 2>&10', 'sudo a >/dev/nullx', 'sudo a >| /dev/null', "sudo tee x <<'EOF'\r\nb\r\nEOF\r\n"]) {
    test(JSON.stringify(command), () => {
      expect(classify(command).isStrict).toBe(false)
    })
  }
})

describe('names that are object properties are plain commands', () => {
  for (const command of ['constructor x', 'toString', 'valueOf', '__proto__']) {
    test(command, () => {
      expect(classify(command)).toEqual({ isStrict: true, found: [], isSudoOnly: false })
    })
  }
})
