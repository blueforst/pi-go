import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cliCommand, piCommandCapabilities } from '../cli-command.js';

describe('Windows npm launchers', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  function install(pkg: string, name: string, entry: string, local: boolean) {
    const prefix = fs.mkdtempSync(path.join(os.tmpdir(), 'Pi 中文 & files '));
    roots.push(prefix);
    const modules = path.join(prefix, 'node_modules');
    const root = path.join(modules, pkg);
    const shim = path.join(local ? path.join(modules, '.bin') : prefix, name + '.cmd');
    const script = path.join(root, entry);
    fs.mkdirSync(path.dirname(shim), { recursive: true });
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(shim, '@exit /B 1');
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ bin: { [name]: entry } }));
    fs.writeFileSync(script, 'console.log(JSON.stringify(process.argv.slice(2)))');
    return { shim, script };
  }

  it.each([
    ['@earendil-works/pi-coding-agent', 'pi', 'dist/bundle/cli.js', true],
    ['@mariozechner/pi-coding-agent', 'pi', 'dist/cli.js', false],
    ['npm', 'npm', 'bin/npm-cli.js', false]
  ] as const)('runs %s with literal arguments, without a shell', (pkg, name, entry, local) => {
    const { shim, script } = install(pkg, name, entry, local);
    const args = ['--session', 'C:\\用户目录\\A & B\\(项目) %TEMP% !.jsonl'];
    const command = cliCommand(shim, args, 'win32');
    expect(command).toEqual({ file: process.execPath, args: [script, ...args] });
    const output = execFileSync(command.file, command.args, { encoding: 'utf8' });
    expect(JSON.parse(output)).toEqual(args);
  });

  it.each([
    ['0.75.4', false, false], ['0.80.3', false, false], ['0.80.4', true, false],
    ['1.2.9', true, false], ['1.3.0', true, true], ['1.12.0', true, true]
  ] as const)(
    'detects the session capabilities of Pi %s from the installed command',
    (version, agentSettled, restoresTools) => {
      const name = '@earendil-works/pi-coding-agent';
      const entry = 'dist/bundle/cli.js';
      const { shim, script } = install(name, 'pi', entry, true);
      const file = path.resolve(path.dirname(script), '../../package.json');
      fs.writeFileSync(file, JSON.stringify({ name, version, bin: { pi: entry } }));
      const expected = { agentSettled, restoresTools };
      expect(piCommandCapabilities(cliCommand(shim, [], 'win32'))).toEqual(expected);
      expect(piCommandCapabilities(cliCommand(script, [], 'linux'))).toEqual(expected);
    }
  );

  it('preserves native executables and POSIX launchers, and supports explicit JS paths', () => {
    expect(cliCommand('pi.exe', [], 'win32').file).toBe('pi.exe');
    expect(cliCommand('/opt/pi', [], 'linux').file).toBe('/opt/pi');
    expect(cliCommand('./pi.mjs', ['--version'], 'win32')).toEqual({
      file: process.execPath, args: [path.resolve('pi.mjs'), '--version']
    });
  });

  it('fails clearly on an incomplete installation instead of starting the batch file', () => {
    const { shim, script } = install('npm', 'npm', 'bin/npm-cli.js', false);
    fs.unlinkSync(script);
    expect(() => cliCommand(shim, [], 'win32')).toThrow(/Node.js 入口/);
  });
});
