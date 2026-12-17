import { describe, it, beforeEach, afterEach, expect, mock } from 'bun:test';
import type { AgentSideConnection } from '@agentclientprotocol/sdk';
import type { AmpExecutionRequest, AmpTransport } from './amp-transport.js';
import type { AmpThreadMapping } from './thread-mapping-store.js';

const capturedCalls: { options: Record<string, unknown> }[] = [];
const threadId = 'T-01a03c00-e608-7007-8181-5c1cc56757be';
const mappings = new Map<string, AmpThreadMapping>();

mock.module('@ampcode/sdk', () => ({
  execute: ({ options }: { options: Record<string, unknown> }) => {
    capturedCalls.push({ options });
    return (async function* () {
      yield { type: 'system', subtype: 'init', session_id: threadId };
      yield { type: 'result', subtype: 'success', is_error: false };
    })();
  },
}));

const [{ AmpAcpAgent }, { createAmpTransport }, { BUILTIN_AMP_MODES }] = await Promise.all([
  import('./server.js'),
  import('./amp-transport.js'),
  import('./amp-modes.js'),
]);

const syntheticPluginMode = {
  key: 'synthetic-specialist',
  label: 'Synthetic Specialist',
  description: 'Uses a synthetic plugin agent for specialized work.',
};
const testModeCatalog = async () => ({ modes: [...BUILTIN_AMP_MODES, syntheticPluginMode] });

const mockClient = {
  sessionUpdate: async () => {},
  readTextFile: async () => ({ text: '' }),
  writeTextFile: async () => ({}),
  requestPermission: async () => ({ optionId: '' }),
  createTerminal: async () => ({ id: '' }),
  extMethod: async () => ({}),
  extNotification: async () => {},
} as unknown as AgentSideConnection;

describe('AmpAcpAgent prompt() continue option', () => {
  let agent: InstanceType<typeof AmpAcpAgent>;
  const originalEnv = process.env.AMP_ACP_CONTINUE_LATEST;
  const originalOrbProject = process.env.AMP_ACP_ORB_PROJECT;

  beforeEach(async () => {
    capturedCalls.length = 0;
    mappings.clear();
    delete process.env.AMP_ACP_CONTINUE_LATEST;
    delete process.env.AMP_ACP_ORB_PROJECT;
    agent = new AmpAcpAgent(mockClient, createAmpTransport('sdk'), {
      modeCatalog: testModeCatalog,
      threadStore: {
        load: async (sessionId) => mappings.get(sessionId) ?? null,
        save: async (mapping) => {
          mappings.set(mapping.sessionId, mapping);
        },
      },
    });
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
  });

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.AMP_ACP_CONTINUE_LATEST;
    } else {
      process.env.AMP_ACP_CONTINUE_LATEST = originalEnv;
    }
    if (originalOrbProject === undefined) {
      delete process.env.AMP_ACP_ORB_PROJECT;
    } else {
      process.env.AMP_ACP_ORB_PROJECT = originalOrbProject;
    }
  });

  it('does not set continue on first prompt when env var is unset (default)', async () => {
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'hello' }],
    });

    expect(capturedCalls).toHaveLength(1);
    expect(capturedCalls[0]!.options.continue).toBeUndefined();
    expect(capturedCalls[0]!.options.mode).toBe('medium');
  });

  it.each(['high', 'auto'])('restores %s effort after a cold start without resending creation flags', async (effort) => {
    const { buildAmpCliArgs } = await import('./amp-transport.js');
    const calls: string[][] = [];
    const value = 'vendor/example';
    const discovered = { key: value, label: 'Example', description: 'Summary',
      cliModel: { efforts: ['medium', 'high'], defaultEffort: 'medium' } };
    const create = (online: boolean) => new AmpAcpAgent(mockClient, {
      name: 'cli',
      async *execute({ options }) {
        calls.push(buildAmpCliArgs(options));
        yield { type: 'system', subtype: 'init', session_id: threadId };
      },
    }, {
      modeCatalog: async () => online
        ? { modes: [...BUILTIN_AMP_MODES, discovered], acceptModelIds: true }
        : { modes: BUILTIN_AMP_MODES, acceptModelIds: true, diagnostic: 'offline' },
      threadStore: {
        load: async id => mappings.get(id) ?? null,
        save: async mapping => { mappings.set(mapping.sessionId, mapping); },
      },
    });
    const first = create(false);
    const params = { cwd: '/tmp', mcpServers: [] };
    const { sessionId } = await first.newSession(params);
    const set = (value: string) => first.setSessionConfigOption({ sessionId, configId: 'amp-mode', value });
    for (const bad of ['invented', 'provider/bad model', '--flag/x']) await expect(set(bad)).rejects.toThrow();
    const selected = await set(value);
    expect(selected.configOptions.find(o => o.id === 'amp-mode')?.currentValue).toBe(value);
    await first.setSessionConfigOption({ sessionId, configId: 'reasoning_effort', value: effort });
    const prompt = { sessionId, prompt: [{ type: 'text' as const, text: 'test' }] };
    await first.prompt(prompt);
    expect(calls[0]!.join(' ')).toContain('--model vendor/example');
    if (effort === 'auto') expect(calls[0]).not.toContain('--effort');
    else expect(calls[0]!.join(' ')).toContain('--effort high');
    expect(calls[0]).not.toContain('--mode');
    expect(mappings.get(sessionId)?.effort).toBe(effort);
    first.close();
    const next = create(effort === 'auto');
    const resumed = await next.resumeSession({ ...params, sessionId });
    expect(resumed.configOptions.find(o => o.id === 'reasoning_effort')?.currentValue).toBe(effort);
    expect(resumed.configOptions.find(o => o.id === 'amp-mode')?.currentValue).toBe(value);
    await next.prompt(prompt);
    expect(calls[1]).toContain(threadId);
    for (const arg of ['--model', '--effort', '--mode']) expect(calls[1]).not.toContain(arg);
  });

  it('records Auto selected after resuming a thread with no stored effort', async () => {
    const sessionId = 'S-legacy-123456';
    const model = { key: 'vendor/example', label: 'Example', description: 'Summary',
      cliModel: { efforts: ['medium', 'high'], defaultEffort: 'medium' } };
    mappings.set(sessionId, { sessionId, threadId, model: model.key });
    const create = () => new AmpAcpAgent(mockClient, createAmpTransport('cli'), {
      modeCatalog: async () => ({ modes: [model] }),
      threadStore: {
        load: async id => mappings.get(id) ?? null,
        save: async mapping => { mappings.set(mapping.sessionId, mapping); },
      },
    });
    const params = { sessionId, cwd: '/tmp', mcpServers: [] };
    const resumed = create();
    const initial = await resumed.resumeSession(params);
    expect(initial.configOptions.find(o => o.id === 'reasoning_effort')?.currentValue).toBe('medium');
    const set = (value: string) => resumed.setSessionConfigOption({ sessionId, configId: 'reasoning_effort', value });
    await set('medium');
    expect(mappings.get(sessionId)?.effort).toBeUndefined();
    await expect(set('high')).rejects.toThrow('fixed after the first prompt');
    const automatic = await set('auto');
    expect(automatic.configOptions.find(o => o.id === 'reasoning_effort')?.currentValue).toBe('auto');
    expect(mappings.get(sessionId)?.effort).toBe('auto');
    await expect(set('high')).rejects.toThrow('fixed after the first prompt');
    resumed.close();
    const restored = await create().resumeSession(params);
    expect(restored.configOptions.find(o => o.id === 'reasoning_effort')?.currentValue).toBe('auto');
  });

  it('keeps Top labels out of model IDs, respects filtered catalogs and reports creation errors', async () => {
    const model = { key: 'vendor/chosen', label: 'Example', description: 'Summary',
      cliModel: { topModel: true, efforts: ['low', 'high'], defaultEffort: 'high' } };
    const client = new AmpAcpAgent(mockClient, {
      name: 'cli',
      async *execute({ options }) {
        expect(options.model).toBe(model.key);
        expect(options.effort).toBe('low');
        throw new Error('creation failed');
      },
    }, { modeCatalog: async () => ({ modes: [model, ...BUILTIN_AMP_MODES] }) });
    const { sessionId, configOptions } = await client.newSession({ cwd: '/tmp', mcpServers: [] });
    expect(configOptions.find(o => o.id === 'amp-mode')).toMatchObject({ currentValue: 'medium' });
    const set = (configId: string, value: string) => client.setSessionConfigOption({ sessionId, configId, value });
    await expect(set('amp-mode', 'vendor/filtered')).rejects.toThrow('Unsupported Amp mode');
    const selected = await set('amp-mode', model.key);
    const selector = selected.configOptions.find(o => o.id === 'amp-mode');
    expect(selector?.options[0]).toMatchObject({ name: '★ Example', value: model.key });
    expect(selected.configOptions.find(o => o.category === 'thought_level')?.currentValue).toBe('high');
    const automatic = await set('reasoning_effort', 'auto');
    expect(automatic.configOptions.find(o => o.category === 'thought_level')?.currentValue).toBe('auto');
    await expect(set('reasoning_effort', 'medium')).rejects.toThrow('Unsupported reasoning effort');
    await set('reasoning_effort', 'low');
    await expect(client.prompt({ sessionId, prompt: [{ type: 'text', text: 'test' }] })).rejects.toThrow('vendor/chosen: creation failed');
  });

  it('passes selected Amp mode to the SDK', async () => {
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.setSessionConfigOption({ sessionId: session.sessionId, configId: 'amp-mode', value: 'ultra' });
    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'hello' }],
    });

    expect(capturedCalls).toHaveLength(1);
    expect(capturedCalls[0]!.options.mode).toBe('ultra');
  });

  it('passes a selected plugin mode key to the SDK instead of its display label', async () => {
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'amp-mode',
      value: 'Synthetic Specialist',
    });
    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'hello' }],
    });

    expect(capturedCalls).toHaveLength(1);
    expect(capturedCalls[0]!.options.mode).toBe('synthetic-specialist');
  });

  it('locks Amp mode after the first prompt starts', async () => {
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'hello' }],
    });

    await expect(agent.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'amp-mode',
      value: 'synthetic-specialist',
    })).rejects.toThrow('Amp mode is fixed after the first prompt');
  });

  it('passes low mode to the SDK', async () => {
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.setSessionConfigOption({ sessionId: session.sessionId, configId: 'amp-mode', value: 'low' });
    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'hello' }],
    });

    expect(capturedCalls).toHaveLength(1);
    expect(capturedCalls[0]!.options.mode).toBe('low');
  });

  it('rejects config changes after the Amp process has started', async () => {
    const transport: AmpTransport = {
      name: 'cli',
      async *execute() {
        yield { type: 'system', subtype: 'init', session_id: threadId };
        yield { type: 'result', subtype: 'success', is_error: false };
      },
    };
    agent = new AmpAcpAgent(mockClient, transport);
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'hello' }],
    });

    await expect(agent.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'amp-mode',
      value: 'high',
    })).rejects.toThrow('Session configuration cannot change after the Amp process has started');
  });

  it('rejects config changes after cancellation before Amp reports its thread ID', async () => {
    const transport: AmpTransport = {
      name: 'cli',
      async *execute(request) {
        await new Promise<void>((resolve) => {
          request.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        throw new Error('Amp CLI prompt was cancelled');
      },
    };
    agent = new AmpAcpAgent(mockClient, transport);
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    const prompt = agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'hello' }],
    });
    while (!agent.sessions.get(session.sessionId)?.active) await Promise.resolve();
    await agent.cancel({ sessionId: session.sessionId });
    expect((await prompt).stopReason).toBe('cancelled');

    await expect(agent.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'permission',
      value: 'bypass',
    })).rejects.toThrow('Session configuration cannot change after the Amp process has started');
  });

  it('steers after cancellation before Amp reports its thread ID', async () => {
    const requests: AmpExecutionRequest[] = [];
    const transport: AmpTransport = {
      name: 'cli',
      supportsSteering: true,
      async *execute(request) {
        requests.push(request);
        if (requests.length === 1) {
          await new Promise<void>((resolve) => {
            request.signal.addEventListener('abort', () => resolve(), { once: true });
          });
          throw new Error('Amp CLI prompt was cancelled');
        }
        yield { type: 'result', subtype: 'success', is_error: false };
      },
    };
    agent = new AmpAcpAgent(mockClient, transport);
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    const firstPrompt = agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'first' }],
    });
    while (!agent.sessions.get(session.sessionId)?.active) await Promise.resolve();
    await agent.cancel({ sessionId: session.sessionId });
    expect((await firstPrompt).stopReason).toBe('cancelled');

    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'change direction' }],
    });

    expect(requests.map(({ options, steer }) => ({ continue: options.continue, steer }))).toEqual([
      { continue: undefined, steer: false },
      { continue: undefined, steer: true },
    ]);
  });

  it('does not steer after cancellation when the transport terminates the process', async () => {
    const requests: AmpExecutionRequest[] = [];
    const transport: AmpTransport = {
      name: 'cli',
      async *execute(request) {
        requests.push(request);
        if (requests.length === 1) {
          await new Promise<void>((resolve) => {
            request.signal.addEventListener('abort', () => resolve(), { once: true });
          });
          throw new Error('Amp CLI prompt was cancelled');
        }
        yield { type: 'result', subtype: 'success', is_error: false };
      },
    };
    agent = new AmpAcpAgent(mockClient, transport);
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    const firstPrompt = agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'first' }],
    });
    while (!agent.sessions.get(session.sessionId)?.active) await Promise.resolve();
    await agent.cancel({ sessionId: session.sessionId });
    expect((await firstPrompt).stopReason).toBe('cancelled');

    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'try again' }],
    });

    expect(requests.map(({ steer }) => steer)).toEqual([false, false]);
  });

  it('keeps an immediate steering replacement cancellable while the old prompt unwinds', async () => {
    let releaseCancelledPrompt!: () => void;
    const cancelledPromptReleased = new Promise<void>((resolve) => {
      releaseCancelledPrompt = resolve;
    });
    const requests: AmpExecutionRequest[] = [];
    const transport: AmpTransport = {
      name: 'cli',
      supportsSteering: true,
      async *execute(request) {
        requests.push(request);
        await new Promise<void>((resolve) => {
          request.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        if (requests[0] === request) await cancelledPromptReleased;
        throw new Error('Amp CLI prompt was cancelled');
      },
    };
    agent = new AmpAcpAgent(mockClient, transport);
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    const firstPrompt = agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'first' }],
    });
    while (requests.length < 1) await Promise.resolve();
    await agent.cancel({ sessionId: session.sessionId });

    const replacementPrompt = agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'change direction' }],
    });
    while (requests.length < 2) await Promise.resolve();
    releaseCancelledPrompt();
    expect((await firstPrompt).stopReason).toBe('cancelled');

    await agent.cancel({ sessionId: session.sessionId });
    expect((await replacementPrompt).stopReason).toBe('cancelled');
  });

  it('passes selected permission config to the SDK', async () => {
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.setSessionConfigOption({ sessionId: session.sessionId, configId: 'permission', value: 'bypass' });
    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'hello' }],
    });

    expect(capturedCalls).toHaveLength(1);
    expect(capturedCalls[0]!.options.dangerouslyAllowAll).toBe(true);
  });

  it('uses the SDK for Orb execution and omits local-only options', async () => {
    process.env.AMP_ACP_ORB_PROJECT = 'acme/widgets';
    const localTransport = {
      name: 'cli' as const,
      async *execute() {
        throw new Error('local transport should not execute an Orb prompt');
      },
    };
    agent = new AmpAcpAgent(mockClient, localTransport, { orbTransport: createAmpTransport('sdk') });
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const session = await agent.newSession({
      cwd: '/tmp',
      mcpServers: [{ name: 'local', command: 'node', args: ['server.js'], env: [] }],
    });
    await agent.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'permission',
      value: 'bypass',
    });
    await agent.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'execution-environment',
      value: 'orb',
    });
    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'hello from Orb' }],
    });

    expect(capturedCalls).toHaveLength(1);
    expect(capturedCalls[0]!.options).toMatchObject({
      executor: 'orb',
      project: 'acme/widgets',
      mode: 'medium',
    });
    expect(capturedCalls[0]!.options.dangerouslyAllowAll).toBeUndefined();
    expect(capturedCalls[0]!.options.mcpConfig).toBeUndefined();
  });

  it('continues the same Orb thread on subsequent prompts', async () => {
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'execution-environment',
      value: 'orb',
    });
    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'first' }],
    });
    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'second' }],
    });

    expect(capturedCalls).toHaveLength(2);
    expect(capturedCalls[0]!.options.executor).toBe('orb');
    expect(capturedCalls[1]!.options).toMatchObject({
      executor: 'orb',
      continue: threadId,
    });
  });

  it('rejects switching execution environment after the local CLI process starts', async () => {
    process.env.AMP_ACP_ORB_PROJECT = 'acme/widgets';
    const localCalls: { options: Record<string, unknown> }[] = [];
    const localTransport = {
      name: 'cli' as const,
      async *execute({ options }: { options: Record<string, unknown> }) {
        localCalls.push({ options });
        yield { type: 'system', subtype: 'init', session_id: threadId };
        yield { type: 'result', subtype: 'success', is_error: false };
      },
    };
    agent = new AmpAcpAgent(mockClient, localTransport, { orbTransport: createAmpTransport('sdk') });
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const session = await agent.newSession({
      cwd: '/tmp',
      mcpServers: [{ name: 'local', command: 'node', args: ['server.js'], env: [] }],
    });
    await agent.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'permission',
      value: 'bypass',
    });

    await agent.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text: 'local' }] });
    await expect(agent.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'execution-environment',
      value: 'orb',
    })).rejects.toThrow('Session configuration cannot change after the Amp process has started');

    expect(localCalls).toHaveLength(1);
    expect(localCalls[0]!.options).toMatchObject({
      executor: 'local',
      dangerouslyAllowAll: true,
      mcpConfig: { local: { command: 'node', args: ['server.js'] } },
    });
    expect(capturedCalls).toHaveLength(0);
  });

  it('sets continue=true on first prompt when AMP_ACP_CONTINUE_LATEST is set', async () => {
    process.env.AMP_ACP_CONTINUE_LATEST = '1';
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'hello' }],
    });

    expect(capturedCalls).toHaveLength(1);
    expect(capturedCalls[0]!.options.continue).toBe(true);
  });

  it('passes captured threadId on subsequent prompts regardless of env var', async () => {
    process.env.AMP_ACP_CONTINUE_LATEST = '1';
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'first' }],
    });
    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'second' }],
    });

    expect(capturedCalls).toHaveLength(2);
    expect(capturedCalls[0]!.options.continue).toBe(true);
    expect(capturedCalls[1]!.options.continue).toBe(threadId);
  });

  it('marks the prompt after cancellation as a steer into the active Amp thread', async () => {
    const requests: AmpExecutionRequest[] = [];
    const transport: AmpTransport = {
      name: 'cli',
      supportsSteering: true,
      async *execute(request) {
        requests.push(request);
        yield { type: 'system', subtype: 'init', session_id: threadId };
        if (requests.length === 1) {
          await new Promise<void>((resolve) => {
            if (request.signal.aborted) {
              resolve();
              return;
            }
            request.signal.addEventListener('abort', () => resolve(), { once: true });
          });
          throw new Error('Amp CLI process was aborted');
        }
        yield { type: 'result', subtype: 'success', is_error: false };
      },
    };
    agent = new AmpAcpAgent(mockClient, transport, {
      threadStore: {
        load: async (sessionId) => mappings.get(sessionId) ?? null,
        save: async (mapping) => {
          mappings.set(mapping.sessionId, mapping);
        },
      },
    });
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    const firstPrompt = agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'first' }],
    });

    while (agent.sessions.get(session.sessionId)?.threadId !== threadId) {
      await Promise.resolve();
    }
    await agent.cancel({ sessionId: session.sessionId });
    expect((await firstPrompt).stopReason).toBe('cancelled');

    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'change direction' }],
    });
    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'later follow-up' }],
    });

    expect(requests.map(({ options, steer }) => ({ continue: options.continue, steer }))).toEqual([
      { continue: undefined, steer: false },
      { continue: threadId, steer: true },
      { continue: threadId, steer: false },
    ]);
  });
});
