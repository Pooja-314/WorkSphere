import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TaskDetailPanel,
  type AttachmentDto,
  type CommentDto,
  type TaskActivityDto,
  type TaskDetailPanelProps,
} from '@/components/TaskDetailPanel';
import { apiClient, ApiError, getApiBaseUrl } from '@/lib/apiClient';
import type { MemberDto, TaskDto } from '@/lib/types';

const ORG_ID = '20000000-0000-4000-8000-000000000001';
const PROJECT_ID = '40000000-0000-4000-8000-000000000001';
const USER_OWNER_ID = '10000000-0000-4000-8000-000000000001';
const USER_MEMBER_ID = '10000000-0000-4000-8000-000000000002';
const PARENT_TASK_ID = '50000000-0000-4000-8000-000000000001';
const SUBTASK_ID = '50000000-0000-4000-8000-000000000002';

const BASE_TASK: TaskDto = {
  id: PARENT_TASK_ID,
  organizationId: ORG_ID,
  projectId: PROJECT_ID,
  milestoneId: null,
  parentTaskId: null,
  assigneeId: null,
  title: 'Ship Q3 Auth Hardening',
  description: 'Implement token rotation and session revocation.',
  status: 'IN_PROGRESS',
  priority: 'HIGH',
  dueDate: null,
  version: 3,
  createdAt: '2026-12-06T10:00:00.000Z',
  updatedAt: '2026-12-06T11:00:00.000Z',
};

const EXISTING_SUBTASK: TaskDto = {
  ...BASE_TASK,
  id: SUBTASK_ID,
  parentTaskId: PARENT_TASK_ID,
  title: 'Audit refresh cookie flags',
  status: 'TODO',
  priority: 'MEDIUM',
  version: 1,
};

const MEMBERS: MemberDto[] = [
  {
    id: 'm-1',
    organizationId: ORG_ID,
    userId: USER_OWNER_ID,
    email: 'owner@alpha.dev',
    fullName: 'Alice Owner',
    role: 'OWNER',
    isActive: true,
    joinedAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  },
  {
    id: 'm-2',
    organizationId: ORG_ID,
    userId: USER_MEMBER_ID,
    email: 'bob@alpha.dev',
    fullName: 'Bob Member',
    role: 'TEAM_MEMBER',
    isActive: true,
    joinedAt: '2026-12-02T00:00:00.000Z',
    updatedAt: '2026-12-02T00:00:00.000Z',
  },
];

const COMMENTS: CommentDto[] = [
  {
    id: 'c-own',
    organizationId: ORG_ID,
    taskId: PARENT_TASK_ID,
    authorId: USER_OWNER_ID,
    body: 'Initial security checklist posted.',
    createdAt: '2026-12-06T12:00:00.000Z',
    updatedAt: '2026-12-06T12:00:00.000Z',
  },
  {
    id: 'c-other',
    organizationId: ORG_ID,
    taskId: PARENT_TASK_ID,
    authorId: USER_MEMBER_ID,
    body: 'Looks good, starting implementation.',
    createdAt: '2026-12-06T12:30:00.000Z',
    updatedAt: '2026-12-06T12:30:00.000Z',
  },
];

const ATTACHMENTS: AttachmentDto[] = [
  {
    id: 'att-1',
    organizationId: ORG_ID,
    taskId: PARENT_TASK_ID,
    uploadedById: USER_OWNER_ID,
    fileName: 'threat-model.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 2048,
    createdAt: '2026-12-06T12:15:00.000Z',
  },
];

const ACTIVITIES: TaskActivityDto[] = [
  {
    id: 'act-1',
    organizationId: ORG_ID,
    taskId: PARENT_TASK_ID,
    actorId: USER_OWNER_ID,
    action: 'TASK_STATUS_CHANGED',
    oldValues: { status: 'TODO' },
    newValues: { status: 'IN_PROGRESS' },
    taskVersion: 2,
    requestId: 'req-act-1',
    createdAt: '2026-12-06T11:30:00.000Z',
  },
];

function mockDefaultQueries() {
  return vi.spyOn(apiClient, 'get').mockImplementation(async (path: string) => {
    if (path.includes('/tasks?parentTaskId=')) {
      return { tasks: [EXISTING_SUBTASK] };
    }
    if (path.includes('/milestones')) {
      return { milestones: [] };
    }
    if (path.includes('/members')) {
      return { members: MEMBERS };
    }
    if (path.includes('/comments')) {
      return { comments: COMMENTS };
    }
    if (path.includes('/attachments')) {
      return { attachments: ATTACHMENTS };
    }
    if (path.includes('/activities')) {
      return { activities: ACTIVITIES };
    }
    throw new Error(`Unexpected GET ${path}`);
  });
}

function renderPanel(overrides: Partial<TaskDetailPanelProps> = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const onClose = overrides.onClose ?? vi.fn();
  const onTaskUpdated = overrides.onTaskUpdated ?? vi.fn();

  const view = render(
    <QueryClientProvider client={queryClient}>
      <TaskDetailPanel
        orgId={ORG_ID}
        projectId={PROJECT_ID}
        task={BASE_TASK}
        canWrite={true}
        currentUserId={USER_OWNER_ID}
        onClose={onClose}
        onTaskUpdated={onTaskUpdated}
        onSelectTask={vi.fn()}
        {...overrides}
      />
    </QueryClientProvider>,
  );

  return { ...view, onClose, onTaskUpdated };
}

describe('TaskDetailPanel (A01 Subtasks, Comments, Attachments, Activity & Assignee)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    apiClient.setAccessToken(null);
  });

  it('renders metadata, subtasks, comments, attachments, and activity timeline', async () => {
    mockDefaultQueries();

    renderPanel();

    expect(screen.getByRole('dialog', { name: /task details/i })).toBeInTheDocument();
    expect(screen.getByText('Ship Q3 Auth Hardening')).toBeInTheDocument();
    expect(screen.getByText(/version 3/)).toBeInTheDocument();

    // Subtask rendered
    expect(await screen.findByText('Audit refresh cookie flags')).toBeInTheDocument();

    // Comments rendered with own-comment delete guard
    await waitFor(() => {
      expect(screen.getByText('Initial security checklist posted.')).toBeInTheDocument();
    });
    expect(screen.getByText('Looks good, starting implementation.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete your comment' })).toBeInTheDocument();
    // Only one: the other person's comment cannot be deleted here
    expect(screen.getAllByRole('button', { name: 'Delete your comment' })).toHaveLength(1);

    // Attachment rendered
    expect(screen.getByText('threat-model.pdf')).toBeInTheDocument();
    expect(screen.getByText(/2\.0 KB/i)).toBeInTheDocument();

    // Activity timeline rendered
    expect(await screen.findByText(/moved it from To do to In progress/)).toBeInTheDocument();
  });

  it('creates a subtask with parentTaskId via POST /projects/:projectId/tasks', async () => {
    mockDefaultQueries();
    const postSpy = vi.spyOn(apiClient, 'post').mockResolvedValueOnce({
      task: {
        ...EXISTING_SUBTASK,
        id: '50000000-0000-4000-8000-000000000003',
        title: 'Write rotation unit tests',
      },
    });

    const { onTaskUpdated } = renderPanel();

    fireEvent.change(screen.getByLabelText('New subtask title'), {
      target: { value: 'Write rotation unit tests' },
    });
    fireEvent.click(screen.getByRole('button', { name: /add subtask/i }));

    await waitFor(() => {
      expect(postSpy).toHaveBeenCalledWith(
        `/organizations/${ORG_ID}/projects/${PROJECT_ID}/tasks`,
        {
          title: 'Write rotation unit tests',
          priority: 'MEDIUM',
          parentTaskId: PARENT_TASK_ID,
        },
      );
    });
    expect(onTaskUpdated).toHaveBeenCalledTimes(1);
  });

  it('validates and posts a new comment, and deletes own comment', async () => {
    mockDefaultQueries();
    const postSpy = vi.spyOn(apiClient, 'post').mockResolvedValueOnce({
      comment: {
        id: 'c-new',
        organizationId: ORG_ID,
        taskId: PARENT_TASK_ID,
        authorId: USER_OWNER_ID,
        body: 'Verified in staging.',
        createdAt: '2026-12-06T13:00:00.000Z',
        updatedAt: '2026-12-06T13:00:00.000Z',
      },
    });
    const deleteSpy = vi.spyOn(apiClient, 'delete').mockResolvedValueOnce({ deleted: true });

    renderPanel();

    await waitFor(() => {
      expect(screen.getByText('Initial security checklist posted.')).toBeInTheDocument();
    });

    // Empty comment triggers Zod validation error without calling API
    fireEvent.click(screen.getByRole('button', { name: /post comment/i }));
    expect(screen.getByRole('alert')).toHaveTextContent(/comment cannot be empty/i);
    expect(postSpy).not.toHaveBeenCalled();

    // Valid comment posts to API
    fireEvent.change(screen.getByLabelText('New comment'), {
      target: { value: 'Verified in staging.' },
    });
    fireEvent.click(screen.getByRole('button', { name: /post comment/i }));

    await waitFor(() => {
      expect(postSpy).toHaveBeenCalledWith(
        `/organizations/${ORG_ID}/tasks/${PARENT_TASK_ID}/comments`,
        { body: 'Verified in staging.' },
      );
    });

    // Delete own comment
    fireEvent.click(screen.getByRole('button', { name: 'Delete your comment' }));
    expect(deleteSpy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete comment' }));
    await waitFor(() => {
      expect(deleteSpy).toHaveBeenCalledWith(`/organizations/${ORG_ID}/comments/c-own`);
    });
  });

  it('uploads an attachment with raw File body, Content-Type, X-File-Name, Authorization and deletes an attachment', async () => {
    mockDefaultQueries();
    apiClient.setAccessToken('test-bearer-token');

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          attachment: {
            id: 'att-2',
            organizationId: ORG_ID,
            taskId: PARENT_TASK_ID,
            uploadedById: USER_OWNER_ID,
            fileName: 'notes.txt',
            mimeType: 'text/plain',
            sizeBytes: 11,
            createdAt: '2026-12-06T13:15:00.000Z',
          },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const deleteSpy = vi.spyOn(apiClient, 'delete').mockResolvedValueOnce({ deleted: true });

    renderPanel();

    await waitFor(() => {
      expect(screen.getByText('threat-model.pdf')).toBeInTheDocument();
    });

    const file = new File(['hello world'], 'नोट्स.txt', { type: 'text/plain' });
    fireEvent.change(screen.getByLabelText('Upload attachment'), {
      target: { files: [file] },
    });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        `${getApiBaseUrl()}/organizations/${ORG_ID}/tasks/${PARENT_TASK_ID}/attachments`,
        expect.objectContaining({
          method: 'POST',
          credentials: 'include',
          body: file,
          headers: expect.objectContaining({
            'Content-Type': 'text/plain',
            'X-File-Name': encodeURIComponent('नोट्स.txt'),
            Authorization: 'Bearer test-bearer-token',
          }),
        }),
      );
    });

    fireEvent.click(screen.getByRole('button', { name: 'Delete attachment threat-model.pdf' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete file' }));
    await waitFor(() => {
      expect(deleteSpy).toHaveBeenCalledWith(`/organizations/${ORG_ID}/attachments/att-1`);
    });
  });

  it('updates task assignee with optimistic version via PATCH /tasks/:taskId', async () => {
    mockDefaultQueries();
    const patchSpy = vi.spyOn(apiClient, 'patch').mockResolvedValueOnce({
      task: { ...BASE_TASK, assigneeId: USER_MEMBER_ID, version: 4 },
    });

    const { onTaskUpdated } = renderPanel();

    await waitFor(() => {
      expect(screen.getByRole('option', { name: /Bob Member/i })).toBeInTheDocument();
    });

    fireEvent.change(screen.getByLabelText('Assignee'), {
      target: { value: USER_MEMBER_ID },
    });

    await waitFor(() => {
      expect(patchSpy).toHaveBeenCalledWith(`/organizations/${ORG_ID}/tasks/${PARENT_TASK_ID}`, {
        version: 3,
        assigneeId: USER_MEMBER_ID,
      });
    });
    expect(onTaskUpdated).toHaveBeenCalledTimes(1);
  });

  it('surfaces 409 VERSION_CONFLICT via ConflictBanner and triggers reload on Reload latest', async () => {
    mockDefaultQueries();
    vi.spyOn(apiClient, 'patch').mockRejectedValueOnce(
      new ApiError({
        status: 409,
        code: 'VERSION_CONFLICT',
        message: 'Task was modified by another request',
        requestId: 'req-conflict-409',
      }),
    );

    const { onTaskUpdated } = renderPanel();

    await waitFor(() => {
      expect(screen.getByRole('option', { name: /Bob Member/i })).toBeInTheDocument();
    });

    fireEvent.change(screen.getByLabelText('Assignee'), {
      target: { value: USER_MEMBER_ID },
    });

    const banner = await screen.findByTestId('concurrency-conflict-banner');
    expect(banner).toBeInTheDocument();
    expect(banner).toHaveTextContent('Task was modified by another request');
    expect(banner).toHaveTextContent('req-conflict-409');

    fireEvent.click(screen.getByRole('button', { name: /reload latest/i }));
    expect(onTaskUpdated).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('concurrency-conflict-banner')).not.toBeInTheDocument();
  });
});
