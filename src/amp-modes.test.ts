import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtemp, mkdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  BUILTIN_AMP_MODES,
  createAmpModeCatalog,
  parsePluginAgentModeMetadata,
} from './amp-modes.js';

const syntheticMode = {
  key: 'synthetic-specialist',
  label: 'Synthetic Specialist',
  description: 'Custom agent mode from an Amp plugin.',
};
const staticMetadata = '// @amp-agent-mode {"key":"synthetic-specialist","label":"Synthetic Specialist"}\n';

describe('parsePluginAgentModeMetadata', () => {
  it('extracts a plugin mode key and label without evaluating plugin code', () => {
    expect(parsePluginAgentModeMetadata(staticMetadata)).toEqual({
      modes: [syntheticMode],
      diagnostics: [],
    });
  });

  it('reports malformed metadata without inventing a mode or model ID', () => {
    expect(parsePluginAgentModeMetadata('// @amp-agent-mode {"key":42}\n')).toMatchObject({
      modes: [],
      diagnostics: ['Ignored malformed @amp-agent-mode metadata.'],
    });
  });
});

describe('createAmpModeCatalog', () => {
  let fixtureDir = '';
  let projectWithPlugin = '';
  let projectWithoutPlugin = '';
  let sideEffectMarker = '';
  const originalModeKeys = process.env.AMP_ACP_MODE_KEYS;
  const originalModeSource = process.env.AMP_ACP_MODE_SOURCE;
  const originalApiKey = process.env.AMP_API_KEY;
  afterEach(() => {
    if (originalApiKey === undefined) delete process.env.AMP_API_KEY;
    else process.env.AMP_API_KEY = originalApiKey;
  });

  beforeAll(async () => {
    delete process.env.AMP_ACP_MODE_KEYS;
    delete process.env.AMP_ACP_MODE_SOURCE;
    fixtureDir = await mkdtemp(path.join(os.tmpdir(), 'amp-mode-catalog-test-'));
    projectWithPlugin = path.join(fixtureDir, 'with-plugin');
    projectWithoutPlugin = path.join(fixtureDir, 'without-plugin');
    sideEffectMarker = path.join(projectWithPlugin, 'plugin-was-executed');
    await mkdir(path.join(projectWithPlugin, '.amp', 'plugins'), { recursive: true });
    await mkdir(projectWithoutPlugin, { recursive: true });
    await writeFile(
      path.join(projectWithPlugin, '.amp', 'plugins', 'synthetic.ts'),
      `${staticMetadata}writeFileSync(${JSON.stringify(sideEffectMarker)}, 'executed');\n`,
    );
  });

  afterAll(async () => {
    if (fixtureDir) await rm(fixtureDir, { recursive: true, force: true });
    if (originalModeKeys === undefined) {
      delete process.env.AMP_ACP_MODE_KEYS;
    } else {
      process.env.AMP_ACP_MODE_KEYS = originalModeKeys;
    }
    if (originalModeSource === undefined) delete process.env.AMP_ACP_MODE_SOURCE;
    else process.env.AMP_ACP_MODE_SOURCE = originalModeSource;
  });

  it('does not select built-in modes for a misspelled source', async () => {
    process.env.AMP_ACP_MODE_SOURCE = 'models-typo';
    try {
      const result = await createAmpModeCatalog()(projectWithoutPlugin);
      expect(result.modes).toEqual([]);
      expect(result.diagnostic).toContain('AMP_ACP_MODE_SOURCE');
    } finally {
      delete process.env.AMP_ACP_MODE_SOURCE;
    }
  });

  it('refreshes available CLI models alongside modes and retries malformed output', async () => {
    const cli = path.join(fixtureDir, 'models.js');
    await writeFile(cli, `if (process.argv.slice(2).join(' ') !== 'models --json') process.exit(1);
      console.log(require('fs').readFileSync('catalog', 'utf8'));`);
    const project = path.join(fixtureDir, 'models-project');
    const plugins = path.join(project, '.amp', 'plugins');
    await mkdir(plugins, { recursive: true });
    await writeFile(path.join(plugins, 'local.ts'), '// @amp-agent-mode {"key":"vendor/local","label":"Local"}\n');
    const file = path.join(project, 'catalog');
    const catalog = createAmpModeCatalog({
      modeSource: 'models', command: process.execPath, commandArgs: [cli],
      modelCacheDirectory: false,
      systemPluginDirectory: path.join(fixtureDir, 'no-system-plugin'),
      globalPluginCacheDirectory: path.join(fixtureDir, 'no-global-plugin'),
      trustPluginDiscovery: false,
    });
    const original = [ 'AMP_ACP_PERSONAL_PLUGIN_PATHS', 'AMP_ACP_WORKSPACE_PLUGIN_PATHS' ].map(key => [key, process.env[key]] as const);
    for (const [key] of original) delete process.env[key];
    try {
      for (const invalid of ['broken', '{"models":[]}']) {
        await writeFile(file, invalid);
        const result = await catalog(project);
        expect(result.diagnostic).toContain('amp models');
        expect(result.modes.at(-1)?.key).toBe('vendor/local');
      }
      await writeFile(file, JSON.stringify({ models: [
        { id: 'vendor/new', name: 'New', available: true },
        { id: 'vendor/top', name: 'Top', available: true, topModel: true, efforts: ['low', 'high'], defaultEffort: 'high' },
        { id: 'vendor/hidden', name: 'Hidden', available: false },
        { id: 'vendor/new', name: 'Duplicate', available: true },
        { id: 'vendor/local', name: 'Conflict', available: true },
        { id: 'vendor-only', available: true },
        { id: 'vendor/na me', available: true },
        null,
      ] }));
      const { modes } = await catalog(project);
      expect(modes.map(m => m.key)).toEqual(['vendor/top', ...BUILTIN_AMP_MODES.map(m => m.key), 'vendor/local', 'vendor/new']);
      expect(modes[0]?.cliModel).toEqual({ topModel: true, efforts: ['low', 'high'], defaultEffort: 'high' });
      expect(modes.at(-1)?.label).toBe('New');
    } finally {
      for (const [key, value] of original) if (value !== undefined) process.env[key] = value;
    }
  });

  it('keeps the last successful models across sessions, backs off and accepts removals on recovery', async () => {
    process.env.AMP_API_KEY = 'fixture-a';
    const cli = path.join(fixtureDir, 'refresh.js');
    await writeFile(cli, `const fs = require('fs'); fs.appendFileSync('calls', 'x');
      console.log(fs.readFileSync('response', 'utf8'));`);
    const file = path.join(projectWithoutPlugin, 'response');
    const respond = (id: string) => writeFile(file, JSON.stringify({ models: [{ id, available: true, efforts: ['high'], defaultEffort: 'high' }] }));
    let now = Date.now();
    const catalog = () => createAmpModeCatalog({
      modeSource: 'models', command: process.execPath, commandArgs: [cli],
      modelCacheDirectory: path.join(fixtureDir, 'model-cache'), now: () => now,
      systemPluginDirectory: path.join(fixtureDir, 'empty'), trustPluginDiscovery: false,
    });
    const open = () => catalog()(projectWithoutPlugin);
    const calls = () => Bun.file(path.join(projectWithoutPlugin, 'calls')).text();
    await respond('test/first');
    const first = catalog();
    await Promise.all([first(projectWithoutPlugin), first(projectWithoutPlugin)]);
    expect((await open()).modes.at(-1)?.key).toBe('test/first');
    expect(await calls()).toBe('x');
    now += 60_001;
    await writeFile(file, 'offline');
    const stale = await open();
    expect(stale.modes.at(-1)?.key).toBe('test/first');
    expect(stale.diagnostic).toContain('cached');
    expect(stale.modes.at(-1)?.cliModel?.efforts).toEqual(['high']);
    await respond('test/next');
    now += 29_999;
    expect((await open()).modes.at(-1)?.key).toBe('test/first');
    expect(await calls()).toBe('xx');
    now += 1;
    const refreshed = await open();
    expect(refreshed.modes.at(-1)?.key).toBe('test/next');
    expect(refreshed.modes.some(m => m.key === 'test/first')).toBe(false);
    expect(await calls()).toBe('xxx');
    await writeFile(file, 'offline');
    process.env.AMP_API_KEY = 'fixture-b';
    expect((await first(projectWithoutPlugin)).modes.some(m => m.key === 'test/next')).toBe(false);
    await open();
    expect(await calls()).toBe('xxxx');
    process.env.AMP_API_KEY = 'fixture-a';
    now += 86_400_000;
    expect((await open()).modes.some(m => m.key === 'test/next')).toBe(false);
  });

  it('isolates logged-in snapshots by active account, server, working directory and CLI invocation', async () => {
    const root = path.join(fixtureDir, 'login');
    const one = path.join(root, 'one');
    const two = path.join(root, 'two');
    const data = path.join(root, 'amp');
    for (const dir of [one, two, data]) await mkdir(dir, { recursive: true });
    const cli = path.join(root, 'cli.js');
    const alternate = path.join(root, 'other-bun');
    await symlink(process.execPath, alternate);
    await writeFile(cli, `const fs = require('fs'); fs.appendFileSync('calls', 'x');
      console.log(fs.readFileSync('response', 'utf8'));`);
    const server = 'https://ampcode.com/';
    const other = 'https://other.example/';
    const login = (user: string, otherUser = user) => writeFile(path.join(data, 'accounts.json'), JSON.stringify({
      active: { [server]: user, [other]: otherUser },
    }));
    const respond = (cwd: string, id: string) => writeFile(path.join(cwd, 'response'), JSON.stringify({
      models: [{ id, available: true }],
    }));
    let now = Date.now();
    const models = async (cwd: string, command = process.execPath, args = [cli]) => {
      const result = await createAmpModeCatalog({
        modeSource: 'models', command, commandArgs: args, now: () => now,
        modelCacheDirectory: path.join(root, 'cache'),
        systemPluginDirectory: path.join(root, 'empty'), trustPluginDiscovery: false,
      })(cwd);
      return result.modes.map(m => m.key).filter(key => key.startsWith('fixture/'));
    };
    const env = ['XDG_DATA_HOME', 'AMP_URL', 'AMP_API_KEY'].map(key => [key, process.env[key]] as const);
    try {
      delete process.env.AMP_API_KEY;
      delete process.env.AMP_URL;
      process.env.XDG_DATA_HOME = root;
      await login('alice');
      await respond(one, 'fixture/one');
      await respond(two, 'fixture/two');
      expect(await models(one)).toEqual(['fixture/one']);
      await writeFile(path.join(one, 'response'), 'offline');
      expect(await models(one)).toEqual(['fixture/one']);
      expect(await models(two)).toEqual(['fixture/two']);
      await login('bob');
      expect(await models(one)).toEqual([]);
      await login('alice');
      process.env.AMP_URL = other;
      expect(await models(one)).toEqual([]);
      delete process.env.AMP_URL;
      expect(await models(one, alternate)).toEqual([]);
      expect(await models(one, process.execPath, [cli, 'other'])).toEqual([]);
      expect(await Bun.file(path.join(one, 'calls')).text()).toBe('xxxxx');
      now += 60_001;
      expect(await models(one)).toEqual(['fixture/one']);
      expect(await Bun.file(path.join(one, 'calls')).text()).toBe('xxxxxx');
      expect(await Bun.file(path.join(two, 'calls')).text()).toBe('x');

      process.env.AMP_URL = other;
      await login('alice', 'bob');
      await respond(two, 'fixture/bob');
      expect(await models(two)).toEqual(['fixture/bob']);
      await writeFile(path.join(two, 'response'), 'offline');
      expect(await models(two)).toEqual(['fixture/bob']);
      expect(await Bun.file(path.join(two, 'calls')).text()).toBe('xx');
      await login('alice', 'carol');
      expect(await models(two)).toEqual([]);
      expect(await Bun.file(path.join(two, 'calls')).text()).toBe('xxx');
      await login('alice', 'bob');
      expect(await models(two)).toEqual(['fixture/bob']);
    } finally {
      for (const [key, value] of env) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('discovers static plugin metadata per working directory and preserves the built-in modes', async () => {
    const catalog = createAmpModeCatalog({
      systemPluginDirectory: path.join(fixtureDir, 'no-system-plugin'),
      globalPluginCacheDirectory: path.join(fixtureDir, 'no-global-plugin'),
    });

    const withPlugin = await catalog(projectWithPlugin);
    const withoutPlugin = await catalog(projectWithoutPlugin);
    await catalog(projectWithPlugin);

    expect(withPlugin).toEqual({ modes: [...BUILTIN_AMP_MODES, syntheticMode] });
    expect(withoutPlugin).toEqual({ modes: BUILTIN_AMP_MODES });
    await expect(stat(sideEffectMarker)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('follows only the remote Dial in order, including newly saved modes absent from the local cache', async () => {
    const catalog = createAmpModeCatalog({
      modeSource: 'remote',
      readRemoteDial: async () => ['new-remote-mode', syntheticMode.key],
      visibleModeKeys: ['low', 'obsolete-mode'],
      systemPluginDirectory: path.join(fixtureDir, 'no-system-plugin'),
      globalPluginCacheDirectory: path.join(fixtureDir, 'no-global-plugin'),
      trustPluginDiscovery: false,
    });
    const result = await catalog(projectWithPlugin);
    expect(result.modes.map((mode) => mode.key)).toEqual(['new-remote-mode', syntheticMode.key]);
    expect(result.modes[1]).toEqual(syntheticMode);
    expect(result.diagnostic).toBeUndefined();
    await expect(stat(sideEffectMarker)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refreshes the remote Dial for the next session and never falls back after a sync failure', async () => {
    let keys = ['remote-first', 'remote-second'];
    let offline = false;
    const catalog = createAmpModeCatalog({
      modeSource: 'remote',
      readRemoteDial: async () => { if (offline) throw new Error('offline'); return keys; },
      systemPluginDirectory: path.join(fixtureDir, 'no-system-plugin'),
      globalPluginCacheDirectory: path.join(fixtureDir, 'no-global-plugin'),
      trustPluginDiscovery: false,
    });
    const first = await catalog(projectWithoutPlugin);
    keys = ['remote-second', 'remote-new'];
    expect((await catalog(projectWithoutPlugin)).modes.map((mode) => mode.key)).toEqual(keys);
    expect(first.modes.map((mode) => mode.key)).toEqual(['remote-first', 'remote-second']);
    offline = true;
    expect(await catalog(projectWithoutPlugin)).toEqual({ modes: [], diagnostic: 'Remote Amp Dial discovery failed: offline' });
    offline = false;
    expect((await catalog(projectWithoutPlugin)).modes.map((mode) => mode.key)).toEqual(keys);
  });

  it('enables remote discovery through AMP_ACP_MODE_SOURCE', async () => {
    process.env.AMP_ACP_MODE_SOURCE = 'remote';
    try {
      const catalog = createAmpModeCatalog({ readRemoteDial: async () => ['remote-only'] });
      expect((await catalog(projectWithoutPlugin)).modes.map((mode) => mode.key)).toEqual(['remote-only']);
    } finally {
      delete process.env.AMP_ACP_MODE_SOURCE;
    }
  });

  it('reads only plugin entry files and lets a project plugin shadow the same-named system plugin', async () => {
    const project = path.join(fixtureDir, 'entry-precedence-project');
    const systemPluginDirectory = path.join(fixtureDir, 'entry-precedence-system');
    await mkdir(path.join(project, '.amp', 'plugins', 'shared-plugin', 'fixtures'), { recursive: true });
    await mkdir(systemPluginDirectory, { recursive: true });
    await writeFile(
      path.join(project, '.amp', 'plugins', 'shared-plugin', 'index.ts'),
      '// @amp-agent-mode {"key":"project-mode","label":"Project Mode"}\n',
    );
    await writeFile(
      path.join(project, '.amp', 'plugins', 'shared-plugin', 'fixtures', 'not-imported.ts'),
      '// @amp-agent-mode {"key":"fixture-ghost","label":"Fixture Ghost"}\n',
    );
    await writeFile(
      path.join(systemPluginDirectory, 'shared-plugin.ts'),
      '// @amp-agent-mode {"key":"shadowed-mode","label":"Shadowed Mode"}\n',
    );
    const catalog = createAmpModeCatalog({
      systemPluginDirectory,
      globalPluginCacheDirectory: path.join(fixtureDir, 'no-global-plugin'),
      trustPluginDiscovery: false,
    });

    expect((await catalog(project)).modes.map((mode) => mode.key)).toEqual([
      'low',
      'medium',
      'high',
      'ultra',
      'project-mode',
    ]);
  });

  it('keeps distinct identities for explicitly configured plugin roots', async () => {
    const firstPlugin = path.join(fixtureDir, 'configured-plugins', 'first-plugin');
    const secondPlugin = path.join(fixtureDir, 'configured-plugins', 'second-plugin');
    await mkdir(firstPlugin, { recursive: true });
    await mkdir(secondPlugin, { recursive: true });
    await writeFile(
      path.join(firstPlugin, 'index.ts'),
      '// @amp-agent-mode {"key":"first-mode","label":"First Mode"}\n',
    );
    await writeFile(
      path.join(secondPlugin, 'index.ts'),
      '// @amp-agent-mode {"key":"second-mode","label":"Second Mode"}\n',
    );
    const catalog = createAmpModeCatalog({
      workspacePluginDirectories: [firstPlugin, secondPlugin],
      systemPluginDirectory: path.join(fixtureDir, 'no-system-plugin'),
      globalPluginCacheDirectory: path.join(fixtureDir, 'no-global-plugin'),
    });

    expect((await catalog(projectWithoutPlugin)).modes.map((mode) => mode.key)).toEqual([
      'low',
      'medium',
      'high',
      'ultra',
      'first-mode',
      'second-mode',
    ]);
  });

  it('uses only the newest explicitly configured cached workspace plugin revision', async () => {
    const globalPluginCacheDirectory = path.join(fixtureDir, 'global-plugins');
    const stalePlugin = path.join(globalPluginCacheDirectory, 'ampcode.com', 'workspace', 'example@abcdef12');
    const currentPlugin = path.join(globalPluginCacheDirectory, 'ampcode.com', 'workspace', 'example@fedcba98');
    await mkdir(stalePlugin, { recursive: true });
    await mkdir(currentPlugin, { recursive: true });
    await writeFile(
      path.join(stalePlugin, 'index.ts'),
      '// @amp-agent-mode {"key":"stale-specialist","label":"Stale Specialist"}\n',
    );
    await writeFile(
      path.join(currentPlugin, 'index.ts'),
      '// @amp-agent-mode {"key":"workspace-specialist","label":"Workspace Specialist"}\n',
    );
    await utimes(stalePlugin, new Date(1_000), new Date(1_000));
    await utimes(currentPlugin, new Date(2_000), new Date(2_000));
    const catalog = createAmpModeCatalog({
      globalPluginCacheDirectory,
      systemPluginDirectory: path.join(fixtureDir, 'no-system-plugin'),
    });

    expect((await catalog(projectWithoutPlugin)).modes).toContainEqual({
      key: 'workspace-specialist',
      label: 'Workspace Specialist',
      description: 'Custom agent mode from an Amp plugin.',
    });
    expect((await catalog(projectWithoutPlugin)).modes.map((mode) => mode.key)).not.toContain('stale-specialist');
  });

  it('lists only configured mode keys in their configured order', async () => {
    const catalog = createAmpModeCatalog({
      visibleModeKeys: ['synthetic-specialist', 'high', 'low'],
      systemPluginDirectory: path.join(fixtureDir, 'no-system-plugin'),
      globalPluginCacheDirectory: path.join(fixtureDir, 'no-global-plugin'),
    });

    expect((await catalog(projectWithPlugin)).modes).toEqual([
      syntheticMode,
      BUILTIN_AMP_MODES[2],
      BUILTIN_AMP_MODES[0],
    ]);
  });

  it('reads the ordered visible keys from AMP_ACP_MODE_KEYS', async () => {
    const previous = process.env.AMP_ACP_MODE_KEYS;
    process.env.AMP_ACP_MODE_KEYS = 'high,synthetic-specialist,low';
    try {
      const catalog = createAmpModeCatalog({
        systemPluginDirectory: path.join(fixtureDir, 'no-system-plugin'),
        globalPluginCacheDirectory: path.join(fixtureDir, 'no-global-plugin'),
      });

      expect((await catalog(projectWithPlugin)).modes).toEqual([
        BUILTIN_AMP_MODES[2],
        syntheticMode,
        BUILTIN_AMP_MODES[0],
      ]);
    } finally {
      if (previous === undefined) {
        delete process.env.AMP_ACP_MODE_KEYS;
      } else {
        process.env.AMP_ACP_MODE_KEYS = previous;
      }
    }
  });

  it('hides configured keys that are not discovered and reports the mismatch', async () => {
    const catalog = createAmpModeCatalog({
      visibleModeKeys: ['synthetic-specialist', 'not-available'],
      systemPluginDirectory: path.join(fixtureDir, 'no-system-plugin'),
      globalPluginCacheDirectory: path.join(fixtureDir, 'no-global-plugin'),
    });

    await expect(catalog(projectWithPlugin)).resolves.toEqual({
      modes: [syntheticMode],
      diagnostic: 'Configured Amp mode not-available was not discovered for this session and is hidden.',
    });
  });

  it('returns no selectable modes when every configured key is unavailable', async () => {
    const catalog = createAmpModeCatalog({
      visibleModeKeys: ['not-available'],
      systemPluginDirectory: path.join(fixtureDir, 'no-system-plugin'),
      globalPluginCacheDirectory: path.join(fixtureDir, 'no-global-plugin'),
    });

    await expect(catalog(projectWithoutPlugin)).resolves.toEqual({
      modes: [],
      diagnostic: 'Configured Amp mode not-available was not discovered for this session and is hidden.',
    });
  });

  it('does not load plugins through the CLI unless trusted discovery is explicitly enabled', async () => {
    let calls = 0;
    const catalog = createAmpModeCatalog({
      systemPluginDirectory: path.join(fixtureDir, 'no-system-plugin'),
      globalPluginCacheDirectory: path.join(fixtureDir, 'no-global-plugin'),
      listPluginsOutput: async () => {
        calls += 1;
        return '  agent mode: dynamic-only\n';
      },
    });

    expect((await catalog(projectWithPlugin)).modes).toEqual([...BUILTIN_AMP_MODES, syntheticMode]);
    expect(calls).toBe(0);
  });

  it('adds trusted runtime-only mode keys and retries a failed trusted discovery', async () => {
    let attempts = 0;
    const catalog = createAmpModeCatalog({
      trustPluginDiscovery: true,
      systemPluginDirectory: path.join(fixtureDir, 'no-system-plugin'),
      globalPluginCacheDirectory: path.join(fixtureDir, 'no-global-plugin'),
      listPluginsOutput: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('temporary plugin host failure');
        return '  agent mode: dynamic-only\n';
      },
    });

    const failed = await catalog(projectWithoutPlugin);
    expect(failed).toMatchObject({
      modes: BUILTIN_AMP_MODES,
      diagnostic: 'Trusted Amp plugin discovery failed: temporary plugin host failure',
    });

    expect(await catalog(projectWithoutPlugin)).toEqual({
      modes: [
        ...BUILTIN_AMP_MODES,
        {
          key: 'dynamic-only',
          label: 'dynamic-only',
          description: 'Custom agent mode from an Amp plugin. Its label is unavailable from the CLI.',
        },
      ],
    });
    expect(attempts).toBe(2);
  });
});
