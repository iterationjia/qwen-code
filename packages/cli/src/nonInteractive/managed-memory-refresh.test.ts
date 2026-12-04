/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkflowRunRegistry } from '@qwen-code/qwen-code-core/agents/workflow-run-registry.js';
import {
  ApprovalMode,
  type Config,
} from '@qwen-code/qwen-code-core/config/config.js';
import { executeToolCall } from '@qwen-code/qwen-code-core/core/nonInteractiveToolExecutor.js';
import { LlmEventType } from '@qwen-code/qwen-code-core/core/turn.js';
import {
  clearAutoMemoryRootCache,
  getAutoMemoryRoot,
} from '@qwen-code/qwen-code-core/memory/paths.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolResult,
} from '@qwen-code/qwen-code-core/tools/tools.js';
import type { LoadedSettings } from '../config/settings.js';
import { runNonInteractive } from '../nonInteractiveCli.js';
import { ModSession } from '../services/mod-session.js';
import { _resetCleanupFunctionsForTest } from '../utils/cleanup.js';
import { _resetExitLatchForTest } from '../utils/errors.js';

vi.mock('@qwen-code/qwen-code-core/core/nonInteractiveToolExecutor.js', () => ({
  executeToolCall: vi.fn(),
}));
vi.mock('../services/review-worktree-lease.js', () => ({
  cleanupReviewWorktreeLeases: vi.fn(),
}));
vi.mock('../services/CommandService.js', () => ({
  CommandService: {
    create: async () => ({
      getCommands: () => [],
      getCommandsForMode: () => [],
    }),
  },
}));
vi.mock('../ui/hooks/atCommandProcessor.js', () => ({
  handleAtCommand: async ({ query }: { query: string }) => ({
    processedQuery: [{ text: query }],
    shouldProceed: true,
  }),
}));

describe('headless managed auto-memory refresh (#14877)', () => {
  afterEach(() => {
    _resetCleanupFunctionsForTest();
    _resetExitLatchForTest();
    vi.restoreAllMocks();
  });

  it.each([
    { mode: 'legacy loop', kind: 'legacy' },
    { mode: 'shared loop scheduler', kind: 'scheduler' },
    { mode: 'shared loop Mod executor', kind: 'mod' },
  ] as const)(
    'rebuilds MEMORY.md and refreshes instructions before the next round ($mode)',
    async ({ kind }) => {
      const originalMemoryBase = process.env['QWEN_CODE_MEMORY_BASE_DIR'];
      const tmpDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'headless-memory-refresh-'),
      );
      const projectRoot = path.join(tmpDir, 'project');
      const memoryBase = path.join(tmpDir, 'memory');
      await fs.mkdir(projectRoot, { recursive: true });
      process.env['QWEN_CODE_MEMORY_BASE_DIR'] = memoryBase;
      clearAutoMemoryRootCache();

      try {
        vi.spyOn(process.stdout, 'write').mockReturnValue(true);
        vi.spyOn(process.stderr, 'write').mockReturnValue(true);

        const refreshHierarchicalMemory = vi.fn().mockResolvedValue(undefined);
        const refreshSystemInstruction = vi.fn().mockResolvedValue(undefined);
        const memoryRoot = getAutoMemoryRoot(projectRoot);
        const topicPath = path.join(memoryRoot, 'project', 'conventions.md');
        const indexPath = path.join(memoryRoot, 'MEMORY.md');

        const writeTopicFile = async () => {
          await fs.mkdir(path.dirname(topicPath), { recursive: true });
          await fs.writeFile(
            topicPath,
            [
              '---',
              'name: Headless Convention',
              'description: Keep memory index fresh in headless runs',
              'type: project',
              '---',
              '',
              'Rebuild MEMORY.md after managed writes.',
            ].join('\n'),
            'utf8',
          );
        };

        let indexDuringFollowUpRound = '';
        let round = 0;
        const client = {
          sendMessageStream: vi.fn(async function* () {
            round += 1;
            if (round === 1) {
              yield {
                type: LlmEventType.ToolCallRequest,
                value: {
                  callId: 'write-memory-1',
                  name: ToolNames.WRITE_FILE,
                  args: { file_path: topicPath, content: 'topic' },
                  isClientInitiated: false,
                  prompt_id: 'prompt-memory-refresh',
                },
              };
              yield {
                type: LlmEventType.Finished,
                value: {
                  reason: undefined,
                  usageMetadata: { totalTokenCount: 1 },
                },
              };
              return;
            }
            indexDuringFollowUpRound = await fs
              .readFile(indexPath, 'utf8')
              .catch(() => '');
            yield { type: LlmEventType.Content, value: 'Done' };
            yield {
              type: LlmEventType.Finished,
              value: {
                reason: undefined,
                usageMetadata: { totalTokenCount: 1 },
              },
            };
          }),
          admitUserPrompt: vi.fn().mockResolvedValue({ blocked: false }),
          getPendingMemoryTaskPromises: () => [],
          removePendingMemoryTaskPromises: vi.fn(),
          consumePendingMemoryTaskPromises: () => [],
          getHistoryToolCallFingerprints: () => new Map(),
          stripOrphanedUserEntriesFromHistory: vi.fn(),
          recordCompletedToolCall: vi.fn(),
          refreshSystemInstruction,
          addHistory: vi.fn(),
          getChat: () => ({
            getHistory: () => [],
            getHistoryShallow: () => [],
            getDebugResponses: () => [],
          }),
        };

        class TestWriteInvocation extends BaseToolInvocation<
          Record<string, unknown>,
          ToolResult
        > {
          getDescription(): string {
            return 'write topic';
          }
          async execute(): Promise<ToolResult> {
            await writeTopicFile();
            return { llmContent: 'wrote topic', returnDisplay: 'wrote topic' };
          }
        }
        class TestWriteTool extends BaseDeclarativeTool<
          Record<string, unknown>,
          ToolResult
        > {
          constructor() {
            super(ToolNames.WRITE_FILE, 'WriteFile', 'Write file', Kind.Edit, {
              type: 'object',
            });
          }
          protected createInvocation(params: Record<string, unknown>) {
            return new TestWriteInvocation(params);
          }
        }
        const writeTool = new TestWriteTool();
        const getTool = vi.fn((name: string) =>
          name === ToolNames.WRITE_FILE ? writeTool : undefined,
        );

        if (kind === 'mod') {
          vi.spyOn(ModSession, 'create').mockReturnValue({
            initialize: vi.fn().mockResolvedValue(undefined),
            close: vi.fn().mockResolvedValue(undefined),
            flushOutput: vi.fn().mockResolvedValue(undefined),
            flushLogs: vi.fn(),
            syncSession: vi.fn().mockResolvedValue(undefined),
            hasToolHooks: true,
            toolCall: () => undefined,
            submitPrompt: vi.fn(async (text: string) => ({ text })),
            takeSubmittedPrompt: () => undefined,
            discardSubmittedPrompts: () => {},
            notePersonPrompt: vi.fn(),
          } as unknown as ModSession);
        }

        if (kind !== 'scheduler') {
          vi.mocked(executeToolCall).mockImplementation(async (_cfg, req) => {
            await writeTopicFile();
            return {
              callId: req.callId,
              responseParts: [
                {
                  functionResponse: {
                    id: req.callId,
                    name: req.name,
                    response: { output: 'wrote topic' },
                  },
                },
              ],
              resultDisplay: 'wrote topic',
              error: undefined,
              errorType: undefined,
              executionStatus: 'success',
            };
          });
        }

        const config = {
          initialize: async () => {},
          waitForMcpReady: async () => {},
          getWarnings: () => [],
          getSessionId: () => 'headless-memory-session',
          getModel: () => 'test-model',
          getApprovalMode: () => ApprovalMode.YOLO,
          getOutputFormat: () => 'json',
          getIncludePartialMessages: () => false,
          getDebugMode: () => false,
          getLlmClient: () => client,
          getToolRegistry: () => ({
            getTool,
            ensureTool: async (name: string) => getTool(name),
            getAllToolNames: () => [ToolNames.WRITE_FILE],
            getFunctionDeclarations: () => [],
            isDeferredAndHidden: () => false,
          }),
          getMaxSessionTurns: () => 10,
          getMaxWallTimeSeconds: () => -1,
          getMaxToolCalls: () => -1,
          getProjectRoot: () => projectRoot,
          getTargetDir: () => projectRoot,
          isManagedMemoryAvailable: () => true,
          refreshHierarchicalMemory,
          isUnifiedAgentLoopEnabled: () => kind !== 'legacy',
          getMcpServers: () => undefined,
          getCliVersion: () => 'test-version',
          getIdeMode: () => false,
          getFullContext: () => false,
          getContentGeneratorConfig: () => ({}),
          getJsonSchema: () => undefined,
          getFolderTrustFeature: () => false,
          getFolderTrust: () => false,
          isTrustedFolder: () => true,
          getExperimentalZedIntegration: () => false,
          isInteractive: () => false,
          getHookSystem: () => undefined,
          getDisableAllHooks: () => true,
          getConditionalRulesRegistry: () => undefined,
          getSkillManager: () => undefined,
          getPermissionManager: () => undefined,
          addInlineAnnouncedSkillKeys: vi.fn(),
          getChatRecordingService: () => undefined,
          getCwd: () => projectRoot,
          getMessageBus: () => undefined,
          getShellExecutionConfig: () => ({}),
          getTruncateToolOutputThreshold: () => 0,
          getTruncateToolOutputLines: () => 0,
          getSdkMode: () => false,
          getInputFormat: () => 'text',
          getAutoModeDenialState: () => undefined,
          setAutoModeDenialState: vi.fn(),
          setApprovalMode: vi.fn(),
          isCronEnabled: () => false,
          getCronScheduler: () => null,
          getTeamManager: () => null,
          onTeamManagerChange: vi.fn(),
          setModelInvocableCommandsProvider: vi.fn(),
          setModelInvocableCommandsExecutor: vi.fn(),
          getAutoSkillEnabled: () => false,
          getDisabledSlashCommands: () => [],
          getGoalRuntimeReady: async () => ({
            subscribe: () => () => {},
            getSnapshot: () => ({ goal: null }),
          }),
          getBackgroundTaskRegistry: () => ({
            setNotificationCallback: vi.fn(),
            setRegisterCallback: vi.fn(),
            getAll: () => [],
            hasUnfinalizedTasks: () => false,
            abortAll: vi.fn(),
          }),
          getWorkflowRunRegistry: () => new WorkflowRunRegistry(),
          getMonitorRegistry: () => ({
            setNotificationCallback: vi.fn(),
            setRegisterCallback: vi.fn(),
            getRunning: () => [],
            abortAll: vi.fn(),
          }),
          getBackgroundShellRegistry: () => ({ abortAll: vi.fn() }),
          getResumedSessionData: () => undefined,
          consumePendingStartupWorktreeNotice: () => null,
          consumePendingRecoveredAgentsNotice: () => null,
        } as unknown as Config;

        const settings = {
          merged: { security: { auth: { enforcedType: undefined } } },
        } as unknown as LoadedSettings;

        const exitCode = await runNonInteractive(
          config,
          settings,
          'Save convention to memory',
          'prompt-memory-refresh',
        );

        expect(exitCode).toBe(0);
        expect(indexDuringFollowUpRound).toContain('[Headless Convention]');
        expect(indexDuringFollowUpRound).toContain('project/conventions.md');
        expect(refreshHierarchicalMemory).toHaveBeenCalledTimes(1);
        expect(refreshSystemInstruction).toHaveBeenCalledTimes(1);
      } finally {
        if (originalMemoryBase === undefined) {
          delete process.env['QWEN_CODE_MEMORY_BASE_DIR'];
        } else {
          process.env['QWEN_CODE_MEMORY_BASE_DIR'] = originalMemoryBase;
        }
        clearAutoMemoryRootCache();
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    },
  );
});
