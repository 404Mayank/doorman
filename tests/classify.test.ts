import { describe, expect, test } from 'claude-code/testing'

import { classify } from '../hooks/classify'

const kinds = (command: string) => classify(command).found.map(one => one.kind)

describe('finds privilege commands in command position', () => {
  const cases: [string, string[]][] = [
    ['sudo true', ['sudo']],
    ['/usr/bin/sudo true', ['sudo']],
    ['\\sudo true', ['sudo']],
    ['sudoedit /etc/hosts', ['sudo']],
    ['=sudo true', ['sudo']],
    ['sudo -n true', ['sudo']],
    ['make && sudo make install', ['sudo']],
    ['ls | sudo tee /etc/x', ['sudo']],
    ['(cd /tmp; sudo rm x)', ['sudo']],
    ['{ sudo a; }', ['sudo']],
    ['if true; then sudo a; fi', ['sudo']],
    ['while read l; do sudo b "$l"; done < f', ['sudo']],
    ['X=$(sudo y)', ['sudo']],
    ['echo "$(sudo x)"', ['sudo']],
    ['echo `sudo x`', ['sudo']],
    ['diff <(sudo cat /etc/a) b', ['sudo']],
    ['bash -c "sudo a"', ['sudo']],
    ["sh -lc 'doas a'", ['doas']],
    ['eval sudo a', ['sudo']],
    ['env FOO=1 sudo a', ['sudo']],
    ['command sudo a', ['sudo']],
    ['exec sudo a', ['sudo']],
    ['nohup sudo a &', ['sudo']],
    ['time sudo a', ['sudo']],
    ['nice -n 5 sudo a', ['sudo']],
    ['timeout -s KILL 10 sudo a', ['sudo']],
    ['stdbuf -oL sudo a', ['sudo']],
    ['setsid sudo a', ['sudo']],
    ['nocorrect sudo x', ['sudo']],
    ['noglob sudo x', ['sudo']],
    ['xargs -n1 sudo rm < list', ['sudo']],
    ['find . -name x -exec sudo rm {} \\;', ['sudo']],
    ['su -', ['su']],
    ['su --version', ['su']],
    ['pkexec true', ['pkexec']],
    ['run0 --version', ['run0']],
    ['doas true', ['doas']],
    ['cat <<EOF\n$(sudo id)\nEOF', ['sudo']],
    ['sudo a\nsudo b', ['sudo', 'sudo']],
  ]
  for (const [command, expected] of cases) {
    test(JSON.stringify(command), () => {
      expect(kinds(command)).toEqual(expected)
    })
  }
})

describe('ignores mentions that do not run', () => {
  const cases = [
    'echo sudo',
    'echo "sudo rm -rf /"',
    "git commit -m 'use sudo here'",
    'git commit --dry-run -m "sudo"',
    'ls /usr/bin/su',
    'grep -w su file',
    'command -v sudo',
    'command -V sudo',
    'which sudo',
    'man sudo',
    '# sudo a',
    'echo hi # sudo a',
    "cat <<'EOF'\nsudo rm -rf /\nEOF",
    'cat <<EOF\nsudo rm -rf /\nEOF',
    'cat <<-"EOF"\n\tsudo x\n\tEOF',
    'sudoku --solve',
    'pseudo sudo',
    'echo $SUDO_USER',
  ]
  for (const command of cases) {
    test(JSON.stringify(command), () => {
      expect(kinds(command)).toEqual([])
    })
  }
})

describe('records the words sudo receives', () => {
  test('static words', () => {
    const [one] = classify("sudo -u root tee '/etc/x y'").found
    expect(one?.words).toEqual(['sudo', '-u', 'root', 'tee', '/etc/x y'])
    expect(one?.isStatic).toBe(true)
  })
  test('a variable makes it dynamic', () => {
    expect(classify('sudo rm "$X"').found[0]?.isStatic).toBe(false)
  })
  test('a glob makes it dynamic', () => {
    expect(classify('sudo rm /tmp/*.log').found[0]?.isStatic).toBe(false)
  })
  test('a command found through xargs is dynamic', () => {
    expect(classify('xargs sudo rm < list').found[0]?.isStatic).toBe(false)
  })
})

describe('sudo-only is narrow', () => {
  const sudoOnly = [
    'sudo pacman -S foo',
    'sudo a && sudo b',
    'sudo a; sudo b',
    'sudo a | sudo b',
    '\\sudo a',
    "sudo tee /etc/x <<'EOF'\nline\nEOF",
    'sudo tee /etc/x <<< "line"',
  ]
  for (const command of sudoOnly) {
    test(`yes: ${JSON.stringify(command)}`, () => {
      expect(classify(command).isSudoOnly).toBe(true)
    })
  }
  const notSudoOnly = [
    '/usr/bin/sudo systemctl start tailscaled',
    './sudo x',
    '/tmp/x/sudo y',
    'LD_PRELOAD=x sudo y',
    'PATH=/tmp:$PATH sudo x',
    'sudo true > ~/.bashrc',
    'sudo cat /etc/shadow 2>&1',
    'sudoedit /etc/x',
    '=sudo x',
    'sudo $X',
    'sudo rm *.log',
    'sudo cat <(echo x)',
    'make && sudo make install',
    'sudo a | grep x',
    'env sudo a',
    'nocorrect sudo x',
    'bash -c "sudo a"',
    'echo hi',
    '',
    "cat <<EOF\n$(id)\nEOF",
  ]
  for (const command of notSudoOnly) {
    test(`no: ${JSON.stringify(command)}`, () => {
      expect(classify(command).isSudoOnly).toBe(false)
    })
  }
})

describe('misses fail safe', () => {
  test('an unknown wrapper around sudo is neither found nor sudo-only', () => {
    const result = classify('chrt 1 sudo x')
    expect(result.found).toEqual([])
    expect(result.isSudoOnly).toBe(false)
  })
  test('a variable as the command word is unclear, never a deny', () => {
    const result = classify('$CMD -i')
    expect(result.isUnclear).toBe(true)
    expect(result.found).toEqual([])
  })
  test('an unterminated quote is unclear', () => {
    expect(classify("sudo 'a").isUnclear).toBe(true)
    expect(classify("sudo 'a").isSudoOnly).toBe(false)
  })
  test('a dynamic bash -c script is unclear', () => {
    expect(classify('bash -c "$S"').isUnclear).toBe(true)
  })
  test('a case statement is unclear and not sudo-only', () => {
    const result = classify('case $x in a) sudo y;; esac')
    expect(result.isUnclear).toBe(true)
    expect(result.isSudoOnly).toBe(false)
  })
})
