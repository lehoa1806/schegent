// Round 10 M093 — real-browser scroll restoration across lazy Operations tiers.
//
// jsdom has no layout engine, so writing scrollTop onto a short `{#await}`
// loading placeholder appears to stick in jsdom while a real browser clamps it
// to 0. These two cases verify in Chromium that walking Back from a Task to a
// tall Queue Detail list, and Back from a member Task to a scrolled Workflow
// run, restores the exact scroll offset with NO subsequent snapshot push.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { ConnectedRunProjection } from '../../src/contracts/sidebar-ipc/workflow-run';
import type { WorkflowSnapshot } from '../../src/ui/sidebar/snapshot';
import { workflowSnapshot } from '../visual/fixtures/workflow-snapshot';

const EXAMPLE_WORKFLOW = resolve(__dirname, '../../examples/speckit-new-feature.workflow.yaml');
const QUEUE_ID = 'default';
const RUN_ID = 'cr-scroll-restore';
const VIEWPORT = { width: 1200, height: 640 } as const;

function readNodeIds(): readonly string[] {
  const yaml = readFileSync(EXAMPLE_WORKFLOW, 'utf8');
  return [...yaml.matchAll(/^\s*- nodeId: (\S+)$/gm)].map((match) => match.at(1) ?? '');
}

function buildTallQueueSnapshot(nodeIds: readonly string[]): WorkflowSnapshot {
  const [baseQueue] = workflowSnapshot.queues;
  const [taskTemplate] = baseQueue.tasks;
  const [first = '', second = '', live = ''] = nodeIds;
  const leafTask = (
    id: string,
    phaseId: string,
    position: number,
    status: 'failed' | 'completed' | 'in-flight'
  ) => ({
    ...taskTemplate,
    id,
    label: `Task: ${phaseId}`,
    position,
    status,
    currentPhase: status === 'in-flight' ? phaseId : null,
    currentPipelineId: phaseId,
    hasOnDiskLogs: true
  });

  const memberTasks = [
    leafTask('t-first-a1', first, 0, 'failed'),
    leafTask('t-first-a2', first, 1, 'completed'),
    leafTask('t-second', second, 2, 'completed'),
    leafTask('t-live', live, 3, 'in-flight')
  ];
  const pendingTasks = Array.from({ length: 30 }, (_, index) => ({
    ...taskTemplate,
    id: `t-tall-${index}`,
    label: `Tall queue task #${index + 1} with realistic description text`,
    position: index + 4,
    status: 'pending' as const,
    currentPhase: null,
    hasOnDiskLogs: false
  }));

  const latest = new Map([
    [first, 't-first-a2'],
    [second, 't-second'],
    [live, 't-live']
  ]);
  const liveIndex = nodeIds.indexOf(live);
  const run: ConnectedRunProjection = {
    connectedRunId: RUN_ID,
    workflowId: 'speckit-new-feature',
    revision: 4,
    hydrating: false,
    queueId: QUEUE_ID,
    status: 'in-flight',
    rootInvocationId: 'inv-root',
    activeInvocationId: 'inv-root',
    nodes: nodeIds.map((nodeId, index) => {
      const latestQueueItemId = latest.get(nodeId);
      return {
        nodeId,
        pipelineId: nodeId,
        nodeKind: 'phase' as const,
        actions: [],
        state:
          index < liveIndex
            ? ('completed' as const)
            : index === liveIndex
              ? ('in-flight' as const)
              : ('unvisited' as const),
        attemptCount: nodeId === first ? 2 : latestQueueItemId === undefined ? 0 : 1,
        ...(latestQueueItemId === undefined ? {} : { latestQueueItemId })
      };
    }),
    invocations: [
      {
        invocationId: 'inv-root',
        parentInvocationId: null,
        workflowId: 'speckit-new-feature',
        workflowName: 'Spec-kit New Feature',
        depth: 0,
        nodePath: '',
        status: 'in-flight',
        currentNodeId: live,
        activeAttemptId: 'a4',
        activeAttemptIndex: 1,
        allowedActions: [],
        waitingReason: null,
        pauseCause: null,
        failureReason: null,
        pendingRetryAt: null,
        pendingRetryCause: null,
        outputPortIds: [],
        attempts: [
          { attemptId: 'a1', attemptIndex: 1, nodeId: first, nodeKind: 'phase', status: 'failed', startedAt: 1, endedAt: 2, queueItemId: 't-first-a1' },
          { attemptId: 'a2', attemptIndex: 2, nodeId: first, nodeKind: 'phase', status: 'completed', startedAt: 3, endedAt: 4, queueItemId: 't-first-a2' },
          { attemptId: 'a3', attemptIndex: 1, nodeId: second, nodeKind: 'phase', status: 'completed', startedAt: 5, endedAt: 6, queueItemId: 't-second' },
          { attemptId: 'a4', attemptIndex: 1, nodeId: live, nodeKind: 'phase', status: 'in-flight', startedAt: 7, queueItemId: 't-live' }
        ]
      }
    ]
  };

  return {
    ...workflowSnapshot,
    queues: [
      {
        ...baseQueue,
        pendingCount: pendingTasks.length,
        inFlightRun: {
          ...baseQueue.inFlightRun,
          feature: { ...baseQueue.inFlightRun.feature, id: 't-live' }
        },
        tasks: [...memberTasks, ...pendingTasks]
      }
    ],
    connectedRuns: [run]
  };
}

async function openQueueDetail(page: Page, snapshot: WorkflowSnapshot): Promise<void> {
  await page.setViewportSize(VIEWPORT);
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === 'http://127.0.0.1:4173') {
      await route.continue();
      return;
    }
    await route.fulfill({ status: 200, contentType: 'text/css', body: '' });
  });
  await page.goto('/dashboard.html');
  await page.evaluate((payload) => {
    const host = globalThis as unknown as { dispatchEvent(event: unknown): boolean };
    host.dispatchEvent(new MessageEvent('message', { data: { type: 'STATE_SNAPSHOT', payload } }));
  }, JSON.parse(JSON.stringify(snapshot)) as unknown);
  await page.getByTestId('dashboard-route-operations').click();
  await page.getByTestId(`queue-card-${QUEUE_ID}`).click();
  await expect(page.getByTestId('queue-detail-tier')).toBeVisible();
}

async function scrollOperationsTo(page: Page, targetTop: number): Promise<number> {
  return (await page.evaluate(
    `new Promise((resolve) => {
      const scroller = document.querySelector('[data-testid="operations-scroll"]');
      if (scroller === null) { resolve(0); return; }
      scroller.scrollTop = ${String(targetTop)};
      scroller.dispatchEvent(new Event('scroll'));
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(scroller.scrollTop)));
    })`
  )) as number;
}

async function readOperationsScrollTop(page: Page): Promise<number> {
  return (await page.evaluate(
    `new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const scroller = document.querySelector('[data-testid="operations-scroll"]');
        resolve(scroller === null ? 0 : scroller.scrollTop);
      }));
    })`
  )) as number;
}

test.describe('Round 10 M093 — scroll restoration across lazy Operations tiers', () => {
  const nodeIds = readNodeIds();
  const snapshot = buildTallQueueSnapshot(nodeIds);

  test('restores exact scroll offset on Back from a Task to a tall Queue Detail list with no further snapshot', async ({
    page
  }) => {
    await openQueueDetail(page, snapshot);
    const savedOffset = await scrollOperationsTo(page, 380);
    expect(savedOffset).toBeGreaterThan(200);

    await page.getByTestId('queue-task-row-t-tall-12').click();
    await expect(page.getByTestId('run-detail-tier')).toBeVisible();

    // Navigate Back without pushing any new snapshot.
    await page.getByTestId('run-detail-back').click();
    await expect(page.getByTestId('queue-detail-tier')).toBeVisible();

    const restored = await readOperationsScrollTop(page);
    expect(Math.abs(restored - savedOffset)).toBeLessThanOrEqual(2);
  });

  test('restores exact scroll offset on Back from a member Task to a scrolled Workflow run with no further snapshot', async ({
    page
  }) => {
    await openQueueDetail(page, snapshot);
    await page.getByTestId(`queue-run-row-${RUN_ID}`).click();
    await expect(page.getByTestId('workflow-run')).toBeVisible();

    const savedOffset = await scrollOperationsTo(page, 220);
    expect(savedOffset).toBeGreaterThan(100);

    // Open a member Task from the Workflow topology, then click Back.
    await page.getByTestId('workflow-node-run-label-t-live').click();
    await expect(page.getByTestId('run-detail-tier')).toBeVisible();

    await page.getByTestId('run-detail-back').click();
    await expect(page.getByTestId('workflow-run')).toBeVisible();

    const restored = await readOperationsScrollTop(page);
    expect(Math.abs(restored - savedOffset)).toBeLessThanOrEqual(2);
  });
});
