import {
  RequestError,
  type AgentSideConnection,
  type Agent,
  type InitializeRequest,
  type InitializeResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  type ResumeSessionRequest,
  type ResumeSessionResponse,
  type ForkSessionRequest,
  type ForkSessionResponse,
  type AuthenticateRequest,
  type AuthenticateResponse,
  type CancelNotification,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
  type SetSessionModeRequest,
  type SetSessionModeResponse,
  type ReadTextFileRequest,
  type ReadTextFileResponse,
  type WriteTextFileRequest,
  type WriteTextFileResponse,
  type ClientCapabilities,
  type SessionConfigOption,
  type LoadSessionRequest,
  type LoadSessionResponse,
} from '@agentclientprotocol/sdk';
import {
  createAmpTransport,
  isAmpThreadId,
  setAmpThreadArchived,
  type AmpExecutionOptions,
  type AmpPromptContent,
  type AmpThreadLifecycleOptions,
  type AmpTransport,
} from './amp-transport.js';
import { createAmpModeCatalog, EFFORTS, isModelId, type AmpModeCatalog, type AmpModeOption } from './amp-modes.js';
import { convertAcpMcpServersToAmpConfig, type AmpMcpConfig } from './mcp-config.js';
import {
  FileThreadMappingStore,
  defaultAmpAcpStateDir,
  type AmpThreadMapping,
  type ThreadMappingStore,
} from './thread-mapping-store.js';
import { prepareCliPrompt } from './cli-prompt.js';
import { toAcpNotifications } from './to-acp.js';
import { exportThreadHistory, exportThreadMessages, historyToNotifications, type ThreadHistoryExporter } from './thread-history.js';
import path from 'node:path';
import packageJson from '../package.json';

const PACKAGE_VERSION: string = packageJson.version;
const CONFIG_PERMISSION = 'permission';
const CONFIG_AMP_MODE = 'amp-mode';
const CONFIG_EXECUTOR = 'execution-environment';
const PERMISSION_MODES = ['default', 'bypass'] as const;
const EXECUTORS = ['local', 'orb'] as const;
const THREAD_LIFECYCLE_CAPABILITY = 'amp-acp/thread-lifecycle';
const NATIVE_METADATA_METHOD = 'amp-acp/session/native-metadata';
const SET_ARCHIVED_METHOD = 'amp-acp/thread/set-archived';

type PermissionMode = typeof PERMISSION_MODES[number];
type Executor = typeof EXECUTORS[number];

function isPermissionMode(mode: string): mode is PermissionMode {
  return PERMISSION_MODES.some((permissionMode) => permissionMode === mode);
}

function isExecutor(executor: string): executor is Executor {
  return EXECUTORS.some((candidate) => candidate === executor);
}

function explicitModel(key: string): AmpModeOption {
  return { key, label: key, description: 'Explicit model resolved by Amp.', cliModel: {} };
}

function modelEfforts(s: SessionState): string[] {
  const model = s.ampModes.find(mode => mode.key === s.ampModeKey)?.cliModel;
  return model && s.localCli && s.executor === 'local' ? model.efforts ?? EFFORTS : [];
}

function buildSessionConfigOptions(s: SessionState): SessionConfigOption[] {
  const options: SessionConfigOption[] = [
    {
      type: 'select',
      id: CONFIG_EXECUTOR,
      name: 'Execution Environment',
      description: 'Choose whether Amp runs in the local project or a remote Amp Orb.',
      category: 'mode',
      currentValue: s.executor,
      options: [
        {
          value: 'local',
          name: 'Local',
          description: 'Run Amp on this machine in the directory supplied by the ACP client.',
        },
        {
          value: 'orb',
          name: 'Orb',
          description: 'Run Amp remotely. Project settings control permissions and MCP servers.',
        },
      ],
    },
    {
      type: 'select',
      id: CONFIG_PERMISSION,
      name: 'Permissions',
      description: 'Controls whether Amp uses configured permissions or force-allows tool calls.',
      category: 'mode',
      currentValue: s.mode,
      options: [
        {
          value: 'default',
          name: 'Default',
          description:
            "Use Amp's configured behavior. As of Amp Neo, tools run without prompts unless you've opted into permissions.",
        },
        {
          value: 'bypass',
          name: 'Bypass',
          description: 'Force-allow every tool call, overriding any configured permissions plugin.',
        },
      ],
    },
    {
      type: 'select',
      id: CONFIG_AMP_MODE,
      name: 'Amp Mode',
      description: s.modeDiscoveryDiagnostic
        ? `Select the Amp agent mode. ${s.modeDiscoveryDiagnostic}`
        : 'Select the Amp agent mode. Amp owns model routing for the selected mode.',
      category: 'model',
      currentValue: s.ampModeKey,
      options: s.ampModes.map((mode) => ({
        value: mode.key,
        name: mode.cliModel?.topModel ? `★ ${mode.label}` : mode.label,
        description: mode.description,
      })),
    },
  ];
  const efforts = modelEfforts(s);
  if (efforts.length) {
    const model = s.ampModes.find(mode => mode.key === s.ampModeKey)?.cliModel;
    options.push({
      type: 'select', id: 'reasoning_effort', category: 'thought_level', name: 'Reasoning Effort',
      currentValue: s.effort ?? model?.defaultEffort ?? 'auto',
      options: ['auto', ...efforts].map(value => ({ value, name: value === 'auto' ? 'Auto' : value })),
    });
  }
  return options;
}

interface SessionState {
  threadId: string | null;
  forkSourceThreadId?: string;
  controller: AbortController | null;
  cancelled: boolean;
  steerNextPrompt: boolean;
  active: boolean;
  processStarted: boolean;
  mode: PermissionMode;
  localCli: boolean;
  acceptModelIds: boolean;
  effort?: string;
  ampModeKey: string;
  ampModes: readonly AmpModeOption[];
  modeDiscoveryDiagnostic?: string;
  modeLocked: boolean;
  executor: Executor;
  mcpConfig: AmpMcpConfig;
  cwd: string;
}

interface InitializeResponseWithAgentInfo extends InitializeResponse {
  agentInfo: {
    name: string;
    title: string;
    version: string;
  };
}

type SetThreadArchived = (
  threadId: string,
  archived: boolean,
  options?: AmpThreadLifecycleOptions,
) => Promise<void>;

interface AmpAcpAgentOptions {
  /** Durable original-image files referenced by oversized local CLI prompts. */
  imageDirectory?: string;
  threadStore?: ThreadMappingStore;
  setThreadArchived?: SetThreadArchived;
  exportThread?: ThreadHistoryExporter;
  /** Transport used for Orb execution; defaults to the Amp SDK transport. */
  orbTransport?: AmpTransport;
  /** Retry policy for empty history exports on session/load; mainly for tests. */
  replayRetry?: { attempts: number; delayMs: number };
  /** Lists selectable modes for the session cwd; defaults to the Amp CLI-backed catalog. */
  modeCatalog?: AmpModeCatalog;
}

export class AmpAcpAgent implements Agent {
  private client: AgentSideConnection;
  private transport: AmpTransport;
  private orbTransport: AmpTransport;
  private threadStore: ThreadMappingStore;
  private imageDirectory: string;
  private setThreadArchived: SetThreadArchived;
  sessions = new Map<string, SessionState>();
  private clientCapabilities?: ClientCapabilities;
  private modeCatalog: AmpModeCatalog;

  private exportThread: ThreadHistoryExporter;
  private replayRetry: { attempts: number; delayMs: number };

  constructor(
    client: AgentSideConnection,
    transport = createAmpTransport(),
    options: AmpAcpAgentOptions = {},
  ) {
    this.client = client;
    this.transport = transport;
    this.orbTransport = options.orbTransport ?? createAmpTransport('sdk');
    this.threadStore = options.threadStore ?? new FileThreadMappingStore();
    this.imageDirectory = options.imageDirectory ?? path.join(defaultAmpAcpStateDir(), 'images');
    this.setThreadArchived = options.setThreadArchived ?? setAmpThreadArchived;
    this.exportThread = options.exportThread ?? exportThreadHistory;
    this.replayRetry = options.replayRetry ?? { attempts: 5, delayMs: 2000 };
    this.modeCatalog = options.modeCatalog ?? createAmpModeCatalog();
  }

  async initialize(request: InitializeRequest): Promise<InitializeResponseWithAgentInfo> {
    this.clientCapabilities = request.clientCapabilities;
    console.info(`[acp] amp-acp v${PACKAGE_VERSION} initialized`);
    return {
      protocolVersion: 1,
      agentInfo: {
        name: 'amp-acp',
        title: 'Amp ACP Agent',
        version: PACKAGE_VERSION,
      },
      _meta: { midTurnSteering: typeof this.transport.steer === 'function' },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: this.transport.name === 'cli', embeddedContext: true },
        mcpCapabilities: { http: true, sse: true },
        sessionCapabilities: { resume: {}, fork: {} },
        _meta: {
          [THREAD_LIFECYCLE_CAPABILITY]: {
            version: 1,
            methods: {
              nativeMetadata: NATIVE_METADATA_METHOD,
              setArchived: SET_ARCHIVED_METHOD,
            },
          },
        },
      },
      authMethods: [
        {
          id: 'setup',
          name: 'Amp API Key Setup',
          description: 'Run interactive setup to configure your Amp API key',
          _meta: {
            'terminal-auth': {
              command: getTerminalAuthCommand(),
              args: ['--setup'],
              label: 'Amp API Key Setup',
            },
          },
        },
      ],
    };
  }

  async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
    const sessionId = `S-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

    const mcpConfig = convertAcpMcpServersToAmpConfig(params.mcpServers);
    const cwd = params.cwd || process.cwd();
    const modeCatalogResult = await this.modeCatalog(cwd);
    if (modeCatalogResult.modes.length === 0) {
      const detail = modeCatalogResult.diagnostic
        ? ` ${modeCatalogResult.diagnostic}`
        : '';
      throw RequestError.invalidParams(
        { configId: CONFIG_AMP_MODE },
        `No configured Amp modes were discovered for this session.${detail}`,
      );
    }
    // Preserve the adapter's established default when it remains selectable;
    // a Dial that omits it explicitly falls back to its first visible key.
    const defaultAmpMode = modeCatalogResult.modes.find((mode) => mode.key === 'medium')
      ?? modeCatalogResult.modes[0]!;

    const session: SessionState = {
      threadId: null,
      controller: null,
      cancelled: false,
      steerNextPrompt: false,
      active: false,
      processStarted: false,
      mode: 'default',
      executor: 'local',
      localCli: this.transport.name === 'cli',
      acceptModelIds: modeCatalogResult.acceptModelIds === true,
      ampModeKey: defaultAmpMode.key,
      ampModes: modeCatalogResult.modes,
      modeDiscoveryDiagnostic: modeCatalogResult.diagnostic,
      modeLocked: false,
      mcpConfig,
      cwd,
    };
    this.sessions.set(sessionId, session);

    const result: NewSessionResponse = {
      sessionId,
      configOptions: buildSessionConfigOptions(session),
    };

    this.sendAvailableCommands(sessionId);

    return result;
  }

  async unstable_forkSession(params: ForkSessionRequest): Promise<ForkSessionResponse> {
    const active = this.sessions.get(params.sessionId);
    const mapping = active ? null : await this.threadStore.load(params.sessionId);
    const source = active ?? (mapping ? await this.sessionFromMapping(mapping, params) : null);
    const sourceThreadId = source?.threadId ?? source?.forkSourceThreadId;
    if (!source || !sourceThreadId) {
      throw RequestError.invalidParams(undefined, `No Amp thread context for ACP session ${params.sessionId}`);
    }
    const fork = await this.sessionFromMapping({
      sessionId: params.sessionId,
      threadId: null,
      forkSourceThreadId: sourceThreadId,
      mode: source.mode,
      model: source.ampModeKey,
      effort: source.effort,
      executor: source.executor,
      cwd: source.cwd,
    }, params);
    const sessionId = `S-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    await this.persistSession(sessionId, fork);
    this.sessions.set(sessionId, fork);
    this.sendAvailableCommands(sessionId);
    return { sessionId, configOptions: buildSessionConfigOptions(fork) };
  }

  async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
    let session = this.sessions.get(params.sessionId);

    if (!session) {
      const mapping = await this.threadStore.load(params.sessionId);
      if (!mapping) {
        throw RequestError.invalidParams(undefined, `No durable Amp thread mapping for ACP session ${params.sessionId}`);
      }
      session = await this.sessionFromMapping(mapping, params);
      this.sessions.set(params.sessionId, session);
      console.error(`[acp] loaded session ${params.sessionId} -> thread ${mapping.threadId}`);
    }

    if (session.threadId) {
      try {
        const messages = await exportThreadMessages(
          this.exportThread,
          session.threadId,
          session.cwd,
          this.replayRetry.attempts,
          this.replayRetry.delayMs,
        );
        for (const notification of historyToNotifications(messages, params.sessionId)) {
          await this.client.sessionUpdate(notification);
        }
      } catch (e) {
        // History replay is best-effort: the thread still continues correctly
        // without it, so a failed export must not fail the load.
        console.error('[acp] failed to replay thread history', e);
      }
    }

    this.sendAvailableCommands(params.sessionId);

    return {
      configOptions: buildSessionConfigOptions(session),
    };
  }

  private sendAvailableCommands(sessionId: string): void {
    setImmediate(async () => {
      try {
        await this.client.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [
              {
                name: 'init',
                description: 'Generate an AGENTS.md file for the project',
              },
            ],
          },
        });
      } catch (e) {
        console.error('[acp] failed to send available_commands_update', e);
      }
    });
  }

  private async sessionFromMapping(
    mapping: AmpThreadMapping,
    params: ResumeSessionRequest | LoadSessionRequest | ForkSessionRequest,
  ): Promise<SessionState> {
    const cwd = params.cwd || mapping.cwd || process.cwd();
    const modeCatalog = await this.modeCatalog(cwd);
    if (modeCatalog.modes.length === 0) {
      const detail = modeCatalog.diagnostic ? ` ${modeCatalog.diagnostic}` : '';
      throw RequestError.invalidParams(
        { configId: CONFIG_AMP_MODE },
        `No configured Amp modes were discovered for this session.${detail}`,
      );
    }
    let modes = modeCatalog.modes;
    if (mapping.model && modeCatalog.acceptModelIds && isModelId(mapping.model) && !modes.some(m => m.key === mapping.model)) {
      modes = [...modes, explicitModel(mapping.model)];
    }
    if (mapping.model && !modes.some((mode) => mode.key === mapping.model)) {
      throw RequestError.invalidParams(
        { configId: CONFIG_AMP_MODE, value: mapping.model },
        `The persisted Amp mode ${mapping.model} is not available for this session.`,
      );
    }
    const ampModeKey = mapping.model
      ?? (modeCatalog.modes.find((mode) => mode.key === 'medium') ?? modeCatalog.modes[0]!).key;
    return {
      threadId: mapping.threadId,
      forkSourceThreadId: mapping.forkSourceThreadId,
      controller: null,
      cancelled: false,
      steerNextPrompt: false,
      active: false,
      processStarted: false,
      mode: mapping.mode && isPermissionMode(mapping.mode) ? mapping.mode : 'default',
      ampModeKey,
      localCli: this.transport.name === 'cli',
      acceptModelIds: modeCatalog.acceptModelIds === true,
      effort: mapping.effort && (mapping.effort === 'auto' || EFFORTS.includes(mapping.effort)) ? mapping.effort : undefined,
      ampModes: modes,
      modeDiscoveryDiagnostic: modeCatalog.diagnostic,
      modeLocked: mapping.threadId !== null,
      executor: mapping.executor && isExecutor(mapping.executor) ? mapping.executor : 'local',
      mcpConfig: convertAcpMcpServersToAmpConfig(params.mcpServers),
      cwd,
    };
  }

  private async persistSession(sessionId: string, s: SessionState): Promise<void> {
    if (!s.threadId && !s.forkSourceThreadId) return;
    await this.threadStore.save({
      sessionId,
      threadId: s.threadId,
      forkSourceThreadId: s.forkSourceThreadId,
      mode: s.mode,
      model: s.ampModeKey,
      effort: s.effort,
      executor: s.executor,
      cwd: s.cwd,
    });
  }

  /** Persist best-effort: a failed write must not reject a config change. */
  private async persistSessionQuiet(sessionId: string, s: SessionState): Promise<void> {
    try {
      await this.persistSession(sessionId, s);
    } catch (e) {
      console.error('[acp] failed to persist session settings', e);
    }
  }

  async authenticate(_params: AuthenticateRequest): Promise<AuthenticateResponse> {
    if (process.env.AMP_API_KEY) {
      return {};
    }
    throw RequestError.authRequired();
  }

  async resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse> {
    const mapping = await this.threadStore.load(params.sessionId);
    if (!mapping) {
      throw RequestError.invalidParams(undefined, `No durable Amp thread mapping for ACP session ${params.sessionId}`);
    }
    const session = await this.sessionFromMapping(mapping, params);
    this.sessions.set(params.sessionId, session);
    return { configOptions: buildSessionConfigOptions(session) };
  }

  async prompt(params: PromptRequest): Promise<PromptResponse> {
    const s = this.sessions.get(params.sessionId);
    if (!s) throw new Error('Session not found');
    const transport = s.executor === 'orb' ? this.orbTransport : this.transport;
    if (transport.name !== 'cli' && params.prompt.some((chunk) => chunk.type === 'image')) {
      throw RequestError.invalidParams(undefined, 'Image prompts require the local CLI transport; SDK and Orb execution only accept text');
    }
    for (const chunk of params.prompt) {
      if (chunk.type === 'image' && !['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(chunk.mimeType)) {
        throw RequestError.invalidParams(undefined, `Unsupported image format: ${chunk.mimeType}. Amp accepts JPEG, PNG, GIF, and WebP.`);
      }
    }
    let textInput = '';
    const promptContent: AmpPromptContent[] = [];
    for (const chunk of params.prompt) {
      switch (chunk.type) {
        case 'text':
          if (chunk.text.trim() === '/init') {
            textInput += `Please analyze this codebase and create an AGENTS.md file containing:
1. Build/lint/test commands - especially for running a single test
2. Architecture and codebase structure information, including important subprojects, internal APIs, databases, etc.
3. Code style guidelines, including imports, conventions, formatting, types, naming conventions, error handling, etc.

The file you create will be given to agentic coding tools (such as yourself) that operate in this repository. Make it about 20 lines long.

If there are Cursor rules (in .cursor/rules/ or .cursorrules), Claude rules (CLAUDE.md), Windsurf rules (.windsurfrules), Cline rules (.clinerules), Goose rules (.goosehints), or Copilot rules (in .github/copilot-instructions.md), make sure to include them. Also, first check if there is an existing AGENTS.md or AGENT.md file, and if so, update it instead of overwriting it.`;
          } else {
            textInput += chunk.text;
          }
          break;
        case 'resource_link':
          textInput += `\n${chunk.uri}\n`;
          break;
        case 'resource':
          if ('text' in chunk.resource) {
            textInput += `\n<context ref="${chunk.resource.uri}">\n${chunk.resource.text}\n</context>\n`;
          }
          break;
        case 'image':
          if (textInput) {
            promptContent.push({ type: 'text', text: textInput });
            textInput = '';
          }
          promptContent.push({
            type: 'image',
            source: { type: 'base64', media_type: chunk.mimeType, data: chunk.data },
          });
          break;
        default:
          break;
      }
    }
    if (promptContent.length > 0 && textInput) {
      promptContent.push({ type: 'text', text: textInput });
    }
    const steering = s.active && !s.controller?.signal.aborted;
    const forkPrefix = !s.threadId && !steering && s.forkSourceThreadId
      ? `Use the relevant context from @${s.forkSourceThreadId} for this independent conversation. Read that thread before proceeding with the request below.\n\n`
      : '';
    const input = promptContent.length > 0
      ? (forkPrefix ? [{ type: 'text' as const, text: forkPrefix }, ...promptContent] : promptContent)
      : forkPrefix + textInput;
    const ampPrompt = s.executor === 'local' && transport.name === 'cli'
      ? prepareCliPrompt(input, this.imageDirectory)
      : input;

    const options: AmpExecutionOptions = {
      cwd: s.cwd,
      env: { TERM: 'dumb' },
      ...(transport.name === 'cli' && s.ampModes.find(mode => mode.key === s.ampModeKey)?.cliModel
        ? { model: s.ampModeKey, effort: s.effort === 'auto' ? undefined : s.effort }
        : { mode: s.ampModeKey }),
      executor: s.executor,
    };

    if (s.executor === 'orb') {
      const project = process.env.AMP_ACP_ORB_PROJECT?.trim();
      if (project) options.project = project;
    } else {
      if (s.mode === 'bypass') {
        options.dangerouslyAllowAll = true;
      }

      if (Object.keys(s.mcpConfig).length > 0) {
        options.mcpConfig = s.mcpConfig;
      }
    }

    if (s.threadId) {
      options.continue = s.threadId;
    } else if (!s.forkSourceThreadId && process.env.AMP_ACP_CONTINUE_LATEST) {
      options.continue = true;
      console.error('[acp] AMP_ACP_CONTINUE_LATEST set; continuing latest thread on this installation');
    }

    if (steering) {
      if (s.executor !== 'local' || !transport.steer || !s.controller) {
        throw RequestError.invalidParams(undefined, 'A prompt is already in flight for this session');
      }
      const accepted = await transport.steer({
        sessionId: params.sessionId,
        prompt: ampPrompt,
        options,
        signal: s.controller.signal,
        steer: true,
      });
      if (!accepted) {
        throw RequestError.invalidParams(undefined, 'A prompt with the same echo text is already in flight for this session');
      }
      return { stopReason: 'end_turn' };
    }

    s.cancelled = false;
    s.active = true;
    s.modeLocked = true;
    const steer = s.steerNextPrompt;
    s.steerNextPrompt = false;
    const controller = new AbortController();
    s.controller = controller;
    if (transport.name === 'cli') s.processStarted = true;

    try {
      for await (const message of transport.execute({
        sessionId: params.sessionId,
        prompt: ampPrompt,
        options,
        signal: controller.signal,
        steer: s.executor === 'local' && steer,
      })) {
        if (message.session_id) {
          if (!isAmpThreadId(message.session_id)) {
            throw new Error(`Amp returned an invalid thread ID: ${message.session_id}`);
          }
          if (s.threadId && s.threadId !== message.session_id) {
            throw new Error(`Amp changed thread ID from ${s.threadId} to ${message.session_id}`);
          }
          if (!s.threadId) {
            s.threadId = message.session_id;
            await this.persistSession(params.sessionId, s);
            console.error(`[amp] thread ${s.threadId}`);
          }
        }

        if (message.type === 'assistant' || message.type === 'user') {
          for (const n of toAcpNotifications(message, params.sessionId)) {
            if (forkPrefix && n.update.sessionUpdate === 'user_message_chunk' && n.update.content.type === 'text'
              && n.update.content.text.startsWith(forkPrefix)) {
              n.update.content.text = n.update.content.text.slice(forkPrefix.length);
              if (!n.update.content.text) continue;
            }
            try {
              await this.client.sessionUpdate(n);
            } catch (e) {
              console.error('[acp] sessionUpdate failed', e);
            }
          }
        }

        if (message.type === 'system' && message.subtype === 'retry' && message.retry) {
          const { attempt, maxRetries, delayMs } = message.retry;
          await this.client.sessionUpdate({
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text:
              `Amp connection interrupted; retry ${attempt}/${maxRetries} in ${delayMs / 1000}s.\n` } },
          });
        }

        if (message.type === 'result' && message.is_error) {
          if (typeof message.error === 'string' && isAuthError(message.error)) {
            console.error('[amp] Auth error in result, requesting authentication:', message.error);
            throw RequestError.authRequired();
          }
          throw new Error(message.error ?? 'Amp execution failed');
        }
      }

      return { stopReason: controller.signal.aborted ? 'cancelled' : 'end_turn' };
    } catch (err) {
      if (controller.signal.aborted || (err instanceof Error && (err.name === 'AbortError' || err.message.includes('aborted')))) {
        return { stopReason: 'cancelled' };
      }
      if (err instanceof Error && isAuthError(err.message)) {
        console.error('[amp] Auth error, requesting authentication:', err.message);
        throw RequestError.authRequired();
      }
      console.error('[amp] Execution error:', err);
      if (err instanceof RequestError) throw err;
      const details = err instanceof Error ? err.message : String(err);
      const message = options.model && !s.threadId && !options.continue
        ? `Amp could not start a thread with model ${options.model}: ${details}` : details;
      throw RequestError.internalError({ details }, message);
    } finally {
      if (s.controller === controller) {
        s.active = false;
        s.cancelled = false;
        s.controller = null;
      }
    }
  }

  async cancel(params: CancelNotification): Promise<void> {
    const s = this.sessions.get(params.sessionId);
    if (!s) return;
    if (s.active && s.controller) {
      s.cancelled = true;
      s.steerNextPrompt = s.executor === 'local' && s.processStarted && this.transport.supportsSteering === true;
      s.controller.abort();
    }
  }

  close(): void {
    this.transport.closeAll?.();
  }

  async setSessionConfigOption(params: SetSessionConfigOptionRequest): Promise<SetSessionConfigOptionResponse> {
    const s = this.sessions.get(params.sessionId);
    if (!s) throw new Error('Session not found');
    if (this.transport.name === 'cli' && s.processStarted) {
      throw RequestError.invalidParams(
        { configId: params.configId, value: params.value },
        'Session configuration cannot change after the Amp process has started',
      );
    }
    if (typeof params.value !== 'string') {
      throw RequestError.invalidParams(
        { configId: params.configId, value: params.value },
        `Unsupported value for ${params.configId}`,
      );
    }

    switch (params.configId) {
      case CONFIG_EXECUTOR:
        if (!isExecutor(params.value)) {
          throw new Error(`Unsupported execution environment: ${params.value}`);
        }
        if (s.executor !== params.value) s.effort = undefined;
        s.executor = params.value;
        break;
      case CONFIG_PERMISSION:
        if (!isPermissionMode(params.value)) {
          throw RequestError.invalidParams(
            { configId: params.configId, value: params.value },
            `Unsupported permission mode: ${params.value}`,
          );
        }
        s.mode = params.value;
        break;
      case 'reasoning_effort': {
        const efforts = modelEfforts(s);
        if (!efforts.length || (params.value !== 'auto' && !efforts.includes(params.value))) {
          throw RequestError.invalidParams(undefined, `Unsupported reasoning effort: ${params.value}`);
        }
        const effort = params.value;
        // Legacy threads without a stored effort already delegate to Amp.
        // Remember an explicit Auto, but leave a replay of the displayed default unset.
        if (s.modeLocked && effort !== (s.effort ?? 'auto')) {
          const current = s.ampModes.find(mode => mode.key === s.ampModeKey)?.cliModel;
          if (s.effort === undefined && effort === current?.defaultEffort) break;
          throw RequestError.invalidParams(undefined, 'Reasoning effort is fixed after the first prompt.');
        }
        s.effort = effort;
        break;
      }
      case CONFIG_AMP_MODE:
        if (s.modeLocked && params.value !== s.ampModeKey) {
          throw RequestError.invalidParams(
            { configId: params.configId, value: params.value },
            'Amp mode is fixed after the first prompt. Start a new session to select a different mode.',
          );
        }
        const value = params.value.trim();
        const modeValue = value.toLowerCase();
        const matches = s.ampModes.filter((mode) => mode.key.toLowerCase() === modeValue);
        if (!matches.length && s.acceptModelIds && isModelId(value)) {
          const model = explicitModel(value);
          s.ampModes = [...s.ampModes, model];
          matches.push(model);
        }
        if (!matches.length) matches.push(...s.ampModes.filter(mode => mode.label.toLowerCase() === modeValue));
        if (matches.length !== 1) {
          throw RequestError.invalidParams(
            { configId: params.configId, value: params.value },
            `Unsupported Amp mode: ${params.value}. Select a mode advertised for this session or start a new session after enabling its plugin.`,
          );
        }
        const selectedMode = matches[0];
        if (!selectedMode) {
          throw RequestError.invalidParams(
            { configId: params.configId, value: params.value },
            `Unsupported Amp mode: ${params.value}.`,
          );
        }
        if (s.ampModeKey !== selectedMode.key) s.effort = undefined;
        s.ampModeKey = selectedMode.key;
        break;
      default:
        throw RequestError.invalidParams(
          { configId: params.configId, value: params.value },
          `Unsupported config option: ${params.configId}`,
        );
    }

    await this.persistSessionQuiet(params.sessionId, s);

    const configOptions = buildSessionConfigOptions(s);
    try {
      await this.client.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'config_option_update',
          configOptions,
        },
      });
    } catch (e) {
      console.error('[acp] failed to send config_option_update', e);
    }

    return { configOptions };
  }

  async setSessionMode(params: SetSessionModeRequest): Promise<SetSessionModeResponse> {
    const s = this.sessions.get(params.sessionId);
    if (!s) throw new Error('Session not found');
    if (!isPermissionMode(params.modeId)) {
      throw new Error(`Unsupported mode: ${params.modeId}`);
    }
    s.mode = params.modeId;
    await this.persistSessionQuiet(params.sessionId, s);
    return {};
  }

  async extMethod(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    switch (method) {
      case NATIVE_METADATA_METHOD:
        return this.nativeMetadata(params);
      case SET_ARCHIVED_METHOD:
        return this.updateArchivedState(params);
      default:
        throw RequestError.methodNotFound(method);
    }
  }

  private async nativeMetadata(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (typeof params.sessionId !== 'string') {
      throw RequestError.invalidParams(undefined, 'sessionId must be a string');
    }
    const activeThreadId = this.sessions.get(params.sessionId)?.threadId ?? null;
    const persisted = activeThreadId ? null : await this.threadStore.load(params.sessionId);
    return {
      version: 1,
      sessionId: params.sessionId,
      ampThreadId: activeThreadId ?? persisted?.threadId ?? null,
    };
  }

  private async updateArchivedState(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (typeof params.sessionId !== 'string') {
      throw RequestError.invalidParams(undefined, 'sessionId must be a string');
    }
    if (!isAmpThreadId(params.threadId)) {
      throw RequestError.invalidParams(undefined, 'threadId must be a durable Amp T-... thread ID');
    }
    if (typeof params.archived !== 'boolean') {
      throw RequestError.invalidParams(undefined, 'archived must be a boolean');
    }

    const active = this.sessions.get(params.sessionId);
    const persisted = await this.threadStore.load(params.sessionId);
    const mappedThreadId = active?.threadId ?? persisted?.threadId ?? null;
    if (!mappedThreadId) {
      throw RequestError.invalidParams(
        undefined,
        `No durable Amp thread mapping for ACP session ${params.sessionId}`,
      );
    }
    if (mappedThreadId !== params.threadId) {
      throw RequestError.invalidParams(
        undefined,
        `Amp thread ${params.threadId} does not match ACP session ${params.sessionId}`,
      );
    }

    await this.setThreadArchived(params.threadId, params.archived);
    return { version: 1, threadId: params.threadId, archived: params.archived };
  }

  async readTextFile(params: ReadTextFileRequest): Promise<ReadTextFileResponse> { return this.client.readTextFile(params); }
  async writeTextFile(params: WriteTextFileRequest): Promise<WriteTextFileResponse> { return this.client.writeTextFile(params); }
}

export function isAuthError(message: string): boolean {
  const lower = message.toLowerCase();
  return lower.includes('invalid or missing api key') ||
    lower.includes("run 'amp login'") ||
    lower.includes('authentication') ||
    lower.includes('unauthorized') ||
    lower.includes('no api key found') ||
    (lower.includes('api key') && lower.includes('login flow')) ||
    (lower.includes('api key') && (lower.includes('missing') || lower.includes('invalid')));
}

export function getTerminalAuthCommand(
  argv1: string | undefined = process.argv[1],
  execPath: string = process.execPath,
): string {
  const resolvedArgv1 = argv1 ? path.resolve(argv1) : '';
  if (!resolvedArgv1 || resolvedArgv1.startsWith('/$bunfs/')) {
    return execPath;
  }
  return resolvedArgv1;
}
