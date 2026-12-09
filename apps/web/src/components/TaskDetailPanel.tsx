'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  Download,
  ListTree,
  MessageSquare,
  Paperclip,
  Plus,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { z } from 'zod';
import { ConflictBanner } from '@/components/ConflictBanner';
import { StatusBadge } from '@/components/StateViews';
import { apiClient, ApiError, getApiBaseUrl, isConcurrencyConflict } from '@/lib/apiClient';
import type { OrganizationRole, TaskDto } from '@/lib/types';

export interface OrgMemberDto {
  id: string;
  organizationId: string;
  userId: string;
  email: string;
  fullName: string;
  role: OrganizationRole;
  isActive: boolean;
  joinedAt: string;
  updatedAt: string;
}

export interface CommentDto {
  id: string;
  organizationId: string;
  taskId: string;
  authorId: string;
  body: string;
  createdAt: string;
  updatedAt: string;
}

export interface AttachmentDto {
  id: string;
  organizationId: string;
  taskId: string;
  uploadedById: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
}

export interface TaskActivityDto {
  id: string;
  organizationId: string;
  taskId: string;
  actorId: string;
  action: string;
  oldValues: Record<string, unknown> | null;
  newValues: Record<string, unknown> | null;
  taskVersion: number;
  requestId: string;
  createdAt: string;
}

const createSubtaskSchema = z.object({
  title: z
    .string()
    .trim()
    .min(1, 'Subtask title is required')
    .max(200, 'Subtask title is too long'),
});

const createCommentSchema = z.object({
  body: z.string().trim().min(1, 'Comment cannot be empty').max(5000, 'Comment is too long'),
});

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

interface AssigneeConflictState {
  taskTitle: string;
  expectedVersion: number;
  message: string;
  requestId: string | null;
}

export interface TaskDetailPanelProps {
  orgId: string;
  projectId: string;
  task: TaskDto;
  allTasks: TaskDto[];
  canWrite: boolean;
  currentUserId: string | null;
  onClose: () => void;
  onTaskUpdated: (updatedTask?: TaskDto) => void;
  onSelectTask?: (taskId: string) => void;
}

export function TaskDetailPanel({
  orgId,
  projectId,
  task,
  allTasks,
  canWrite,
  currentUserId,
  onClose,
  onTaskUpdated,
  onSelectTask,
}: TaskDetailPanelProps) {
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [conflict, setConflict] = useState<AssigneeConflictState | null>(null);
  const [assigneeError, setAssigneeError] = useState<string | null>(null);

  const [subtaskTitle, setSubtaskTitle] = useState('');
  const [subtaskError, setSubtaskError] = useState<string | null>(null);

  const [commentBody, setCommentBody] = useState('');
  const [commentError, setCommentError] = useState<string | null>(null);

  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [uploadingAttachment, setUploadingAttachment] = useState(false);

  // Reset transient panel errors when switching to a different task
  useEffect(() => {
    setConflict(null);
    setAssigneeError(null);
    setSubtaskTitle('');
    setSubtaskError(null);
    setCommentBody('');
    setCommentError(null);
    setAttachmentError(null);
  }, [task.id]);

  // Close panel on Escape key
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  const { data: membersRes } = useQuery({
    queryKey: ['org-members', orgId],
    queryFn: () => apiClient.get<{ members: OrgMemberDto[] }>(`/organizations/${orgId}/members`),
    enabled: Boolean(orgId),
  });

  const { data: commentsRes, isLoading: commentsLoading } = useQuery({
    queryKey: ['task-comments', orgId, task.id],
    queryFn: () =>
      apiClient.get<{ comments: CommentDto[] }>(
        `/organizations/${orgId}/tasks/${task.id}/comments?limit=50`,
      ),
    enabled: Boolean(orgId && task.id),
  });

  const { data: attachmentsRes, isLoading: attachmentsLoading } = useQuery({
    queryKey: ['task-attachments', orgId, task.id],
    queryFn: () =>
      apiClient.get<{ attachments: AttachmentDto[] }>(
        `/organizations/${orgId}/tasks/${task.id}/attachments?limit=50`,
      ),
    enabled: Boolean(orgId && task.id),
  });

  const { data: activitiesRes, isLoading: activitiesLoading } = useQuery({
    queryKey: ['task-activities', orgId, task.id],
    queryFn: () =>
      apiClient.get<{ activities: TaskActivityDto[] }>(
        `/organizations/${orgId}/tasks/${task.id}/activities?limit=50`,
      ),
    enabled: Boolean(orgId && task.id),
  });

  const members = useMemo(
    () => (membersRes?.members ?? []).filter((m) => m.isActive),
    [membersRes],
  );

  const memberNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of membersRes?.members ?? []) {
      map.set(m.userId, m.fullName || m.email);
    }
    return map;
  }, [membersRes]);

  const resolveUserLabel = (userId: string): string =>
    memberNameMap.get(userId) ?? `${userId.slice(0, 8)}...`;

  const subtasks = useMemo(
    () => allTasks.filter((t) => t.parentTaskId === task.id),
    [allTasks, task.id],
  );

  const updateAssigneeMutation = useMutation({
    mutationFn: (assigneeId: string | null) =>
      apiClient.patch<{ task: TaskDto }>(`/organizations/${orgId}/tasks/${task.id}`, {
        version: task.version,
        assigneeId,
      }),
    onSuccess: async (res) => {
      setConflict(null);
      setAssigneeError(null);
      onTaskUpdated(res.task);
      await queryClient.invalidateQueries({ queryKey: ['task-activities', orgId, task.id] });
    },
    onError: (err) => {
      if (isConcurrencyConflict(err)) {
        setConflict({
          taskTitle: task.title,
          expectedVersion: task.version,
          message: err.message,
          requestId: err.requestId,
        });
        setAssigneeError(null);
      } else {
        setAssigneeError(err instanceof ApiError ? err.message : 'Failed to update assignee');
      }
    },
  });

  const createSubtaskMutation = useMutation({
    mutationFn: (title: string) =>
      apiClient.post<{ task: TaskDto }>(`/organizations/${orgId}/projects/${projectId}/tasks`, {
        title,
        priority: 'MEDIUM',
        parentTaskId: task.id,
      }),
    onSuccess: async (res) => {
      setSubtaskTitle('');
      setSubtaskError(null);
      onTaskUpdated(res.task);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['tasks', orgId, projectId] }),
        queryClient.invalidateQueries({ queryKey: ['task-activities', orgId, task.id] }),
      ]);
    },
    onError: (err) => {
      setSubtaskError(err instanceof ApiError ? err.message : 'Failed to create subtask');
    },
  });

  const createCommentMutation = useMutation({
    mutationFn: (body: string) =>
      apiClient.post<{ comment: CommentDto }>(`/organizations/${orgId}/tasks/${task.id}/comments`, {
        body,
      }),
    onSuccess: async () => {
      setCommentBody('');
      setCommentError(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['task-comments', orgId, task.id] }),
        queryClient.invalidateQueries({ queryKey: ['task-activities', orgId, task.id] }),
      ]);
    },
    onError: (err) => {
      setCommentError(err instanceof ApiError ? err.message : 'Failed to add comment');
    },
  });

  const deleteCommentMutation = useMutation({
    mutationFn: (commentId: string) =>
      apiClient.delete<{ deleted: boolean }>(`/organizations/${orgId}/comments/${commentId}`),
    onSuccess: async () => {
      setCommentError(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['task-comments', orgId, task.id] }),
        queryClient.invalidateQueries({ queryKey: ['task-activities', orgId, task.id] }),
      ]);
    },
    onError: (err) => {
      setCommentError(err instanceof ApiError ? err.message : 'Failed to delete comment');
    },
  });

  const deleteAttachmentMutation = useMutation({
    mutationFn: (attachmentId: string) =>
      apiClient.delete<{ deleted: boolean }>(`/organizations/${orgId}/attachments/${attachmentId}`),
    onSuccess: async () => {
      setAttachmentError(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['task-attachments', orgId, task.id] }),
        queryClient.invalidateQueries({ queryKey: ['task-activities', orgId, task.id] }),
      ]);
    },
    onError: (err) => {
      setAttachmentError(err instanceof ApiError ? err.message : 'Failed to delete attachment');
    },
  });

  const handleAddSubtask = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const parsed = createSubtaskSchema.safeParse({ title: subtaskTitle });
    if (!parsed.success) {
      setSubtaskError(parsed.error.issues[0]?.message ?? 'Invalid subtask title');
      return;
    }
    setSubtaskError(null);
    createSubtaskMutation.mutate(parsed.data.title);
  };

  const handleAddComment = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const parsed = createCommentSchema.safeParse({ body: commentBody });
    if (!parsed.success) {
      setCommentError(parsed.error.issues[0]?.message ?? 'Invalid comment');
      return;
    }
    setCommentError(null);
    createCommentMutation.mutate(parsed.data.body);
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) {
      return;
    }
    setAttachmentError(null);
    setUploadingAttachment(true);
    try {
      const token = apiClient.getAccessToken();
      const headers: Record<string, string> = {
        'Content-Type': file.type || 'application/octet-stream',
        'X-File-Name': file.name,
      };
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }

      const res = await fetch(
        `${getApiBaseUrl()}/organizations/${orgId}/tasks/${task.id}/attachments`,
        {
          method: 'POST',
          credentials: 'include',
          headers,
          body: file,
        },
      );

      if (!res.ok) {
        let errorMessage = `Upload failed (${res.status})`;
        try {
          const payload = (await res.json()) as { error?: { message?: string } };
          if (payload?.error?.message) {
            errorMessage = payload.error.message;
          }
        } catch {
          // ignore non-JSON error body
        }
        throw new Error(errorMessage);
      }

      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['task-attachments', orgId, task.id] }),
        queryClient.invalidateQueries({ queryKey: ['task-activities', orgId, task.id] }),
      ]);
    } catch (err) {
      setAttachmentError(err instanceof Error ? err.message : 'Failed to upload attachment');
    } finally {
      setUploadingAttachment(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  };

  const handleDownloadAttachment = async (attachment: AttachmentDto) => {
    setAttachmentError(null);
    try {
      const token = apiClient.getAccessToken();
      const headers: Record<string, string> = {};
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
      const res = await fetch(
        `${getApiBaseUrl()}/organizations/${orgId}/attachments/${attachment.id}/download`,
        {
          method: 'GET',
          credentials: 'include',
          headers,
        },
      );
      if (!res.ok) {
        throw new Error(`Download failed (${res.status})`);
      }
      const blob = await res.blob();
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = attachment.fileName;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(objectUrl);
    } catch (err) {
      setAttachmentError(err instanceof Error ? err.message : 'Failed to download attachment');
    }
  };

  const comments = commentsRes?.comments ?? [];
  const attachments = attachmentsRes?.attachments ?? [];
  const activities = activitiesRes?.activities ?? [];

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-slate-950/50">
      <aside
        role="dialog"
        aria-modal="true"
        aria-label="Task details"
        className="flex h-full w-full max-w-2xl flex-col overflow-y-auto border-l border-slate-200 bg-white shadow-2xl dark:border-slate-800 dark:bg-slate-900"
      >
        <div className="sticky top-0 z-10 flex items-start justify-between gap-4 border-b border-slate-200 bg-white px-6 py-4 dark:border-slate-800 dark:bg-slate-900">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="truncate text-lg font-semibold text-slate-900 dark:text-slate-100">
                {task.title}
              </h2>
              <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                v{task.version}
              </span>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <StatusBadge value={task.status} />
              <StatusBadge value={task.priority} />
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close task details"
            className="rounded-md p-1.5 text-slate-500 hover:bg-slate-100 focus:outline-none focus:ring-2 focus:ring-brand-500 dark:hover:bg-slate-800"
          >
            <X className="h-5 w-5" aria-hidden={true} />
          </button>
        </div>

        <div className="space-y-6 p-6">
          {conflict && (
            <ConflictBanner
              taskTitle={conflict.taskTitle}
              expectedVersion={conflict.expectedVersion}
              message={conflict.message}
              requestId={conflict.requestId}
              onReload={() => {
                setConflict(null);
                onTaskUpdated();
              }}
              onDismiss={() => setConflict(null)}
            />
          )}

          {/* Metadata & Assignee */}
          <section aria-label="Task metadata" className="space-y-3">
            {task.description && (
              <p className="text-sm text-slate-600 dark:text-slate-300">{task.description}</p>
            )}
            <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-3">
              <label
                htmlFor="task-assignee-select"
                className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400"
              >
                Assignee
              </label>
              <select
                id="task-assignee-select"
                aria-label="Task assignee"
                value={task.assigneeId ?? ''}
                disabled={!canWrite || updateAssigneeMutation.isPending}
                onChange={(e) => {
                  const nextAssigneeId = e.target.value ? e.target.value : null;
                  updateAssigneeMutation.mutate(nextAssigneeId);
                }}
                className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 disabled:opacity-60 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              >
                <option value="">Unassigned</option>
                {members.map((member) => (
                  <option key={member.userId} value={member.userId}>
                    {member.fullName} ({member.email})
                  </option>
                ))}
              </select>
            </div>
            {assigneeError && (
              <p role="alert" className="text-xs text-red-600 dark:text-red-400">
                {assigneeError}
              </p>
            )}
          </section>

          {/* Subtasks */}
          <section
            aria-label="Subtasks"
            className="space-y-3 border-t border-slate-200 pt-5 dark:border-slate-800"
          >
            <div className="flex items-center gap-2">
              <ListTree className="h-4 w-4 text-slate-500" aria-hidden={true} />
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Subtasks ({subtasks.length})
              </h3>
            </div>

            {subtasks.length === 0 ? (
              <p className="text-xs text-slate-500 dark:text-slate-400">No subtasks yet.</p>
            ) : (
              <ul className="space-y-2">
                {subtasks.map((sub) => (
                  <li
                    key={sub.id}
                    className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 px-3 py-2 text-sm dark:border-slate-800"
                  >
                    {onSelectTask ? (
                      <button
                        type="button"
                        onClick={() => onSelectTask(sub.id)}
                        className="truncate text-left font-medium text-slate-900 hover:text-brand-600 dark:text-slate-100 dark:hover:text-brand-400"
                      >
                        {sub.title}
                      </button>
                    ) : (
                      <span className="truncate font-medium text-slate-900 dark:text-slate-100">
                        {sub.title}
                      </span>
                    )}
                    <div className="flex shrink-0 items-center gap-2">
                      <StatusBadge value={sub.priority} />
                      <StatusBadge value={sub.status} />
                    </div>
                  </li>
                ))}
              </ul>
            )}

            {canWrite && (
              <form onSubmit={handleAddSubtask} className="flex gap-2">
                <input
                  type="text"
                  aria-label="New subtask title"
                  value={subtaskTitle}
                  onChange={(e) => setSubtaskTitle(e.target.value)}
                  placeholder="Add a subtask..."
                  className="flex-1 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                />
                <button
                  type="submit"
                  disabled={createSubtaskMutation.isPending}
                  className="inline-flex items-center gap-1 rounded-md bg-brand-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-brand-700 disabled:opacity-60"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden={true} />
                  Add Subtask
                </button>
              </form>
            )}
            {subtaskError && (
              <p role="alert" className="text-xs text-red-600 dark:text-red-400">
                {subtaskError}
              </p>
            )}
          </section>

          {/* Comments */}
          <section
            aria-label="Comments"
            className="space-y-3 border-t border-slate-200 pt-5 dark:border-slate-800"
          >
            <div className="flex items-center gap-2">
              <MessageSquare className="h-4 w-4 text-slate-500" aria-hidden={true} />
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Comments ({comments.length})
              </h3>
            </div>

            {commentsLoading ? (
              <p className="text-xs text-slate-500">Loading comments...</p>
            ) : comments.length === 0 ? (
              <p className="text-xs text-slate-500 dark:text-slate-400">No comments yet.</p>
            ) : (
              <ul className="space-y-2.5">
                {comments.map((comment) => {
                  const isOwnComment = Boolean(currentUserId && comment.authorId === currentUserId);
                  return (
                    <li
                      key={comment.id}
                      className="rounded-lg border border-slate-200 p-3 dark:border-slate-800"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                          {resolveUserLabel(comment.authorId)}
                        </span>
                        <div className="flex items-center gap-2">
                          <span className="text-xs text-slate-400">
                            {new Date(comment.createdAt).toLocaleString()}
                          </span>
                          {canWrite && isOwnComment && (
                            <button
                              type="button"
                              aria-label={`Delete comment ${comment.id}`}
                              disabled={deleteCommentMutation.isPending}
                              onClick={() => deleteCommentMutation.mutate(comment.id)}
                              className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600 disabled:opacity-50 dark:hover:bg-red-950/40 dark:hover:text-red-400"
                            >
                              <Trash2 className="h-3.5 w-3.5" aria-hidden={true} />
                            </button>
                          )}
                        </div>
                      </div>
                      <p className="mt-1.5 whitespace-pre-wrap text-sm text-slate-800 dark:text-slate-200">
                        {comment.body}
                      </p>
                    </li>
                  );
                })}
              </ul>
            )}

            {canWrite && (
              <form onSubmit={handleAddComment} className="space-y-2">
                <textarea
                  rows={2}
                  aria-label="New comment"
                  value={commentBody}
                  onChange={(e) => setCommentBody(e.target.value)}
                  placeholder="Write a comment..."
                  className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                />
                <div className="flex justify-end">
                  <button
                    type="submit"
                    disabled={createCommentMutation.isPending}
                    className="rounded-md bg-brand-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-brand-700 disabled:opacity-60"
                  >
                    {createCommentMutation.isPending ? 'Posting...' : 'Post Comment'}
                  </button>
                </div>
              </form>
            )}
            {commentError && (
              <p role="alert" className="text-xs text-red-600 dark:text-red-400">
                {commentError}
              </p>
            )}
          </section>

          {/* Attachments */}
          <section
            aria-label="Attachments"
            className="space-y-3 border-t border-slate-200 pt-5 dark:border-slate-800"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Paperclip className="h-4 w-4 text-slate-500" aria-hidden={true} />
                <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Attachments ({attachments.length})
                </h3>
              </div>

              {canWrite && (
                <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800">
                  <Upload className="h-3.5 w-3.5" aria-hidden={true} />
                  {uploadingAttachment ? 'Uploading...' : 'Upload File'}
                  <input
                    ref={fileInputRef}
                    type="file"
                    aria-label="Upload attachment"
                    disabled={uploadingAttachment}
                    onChange={(e) => void handleFileUpload(e)}
                    className="sr-only"
                  />
                </label>
              )}
            </div>

            {attachmentError && (
              <p role="alert" className="text-xs text-red-600 dark:text-red-400">
                {attachmentError}
              </p>
            )}

            {attachmentsLoading ? (
              <p className="text-xs text-slate-500">Loading attachments...</p>
            ) : attachments.length === 0 ? (
              <p className="text-xs text-slate-500 dark:text-slate-400">No attachments yet.</p>
            ) : (
              <ul className="space-y-2">
                {attachments.map((attachment) => (
                  <li
                    key={attachment.id}
                    className="flex items-center justify-between gap-3 rounded-lg border border-slate-200 px-3 py-2 text-sm dark:border-slate-800"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-medium text-slate-900 dark:text-slate-100">
                        {attachment.fileName}
                      </p>
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        {formatBytes(attachment.sizeBytes)} · {attachment.mimeType}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        aria-label={`Download ${attachment.fileName}`}
                        onClick={() => void handleDownloadAttachment(attachment)}
                        className="rounded p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                      >
                        <Download className="h-4 w-4" aria-hidden={true} />
                      </button>
                      {canWrite && (
                        <button
                          type="button"
                          aria-label={`Delete attachment ${attachment.fileName}`}
                          disabled={deleteAttachmentMutation.isPending}
                          onClick={() => deleteAttachmentMutation.mutate(attachment.id)}
                          className="rounded p-1.5 text-slate-400 hover:bg-red-50 hover:text-red-600 disabled:opacity-50 dark:hover:bg-red-950/40 dark:hover:text-red-400"
                        >
                          <Trash2 className="h-4 w-4" aria-hidden={true} />
                        </button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/* Activity History */}
          <section
            aria-label="Activity history"
            className="space-y-3 border-t border-slate-200 pt-5 dark:border-slate-800"
          >
            <div className="flex items-center gap-2">
              <Activity className="h-4 w-4 text-slate-500" aria-hidden={true} />
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Activity History
              </h3>
            </div>

            {activitiesLoading ? (
              <p className="text-xs text-slate-500">Loading activity history...</p>
            ) : activities.length === 0 ? (
              <p className="text-xs text-slate-500 dark:text-slate-400">
                No activity recorded yet.
              </p>
            ) : (
              <ol className="space-y-2 border-l-2 border-slate-200 pl-4 dark:border-slate-800">
                {activities.map((activity) => (
                  <li key={activity.id} className="text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold text-slate-800 dark:text-slate-200">
                        {activity.action}
                      </span>
                      <span className="font-mono text-slate-400">v{activity.taskVersion}</span>
                    </div>
                    <p className="mt-0.5 text-slate-500 dark:text-slate-400">
                      {resolveUserLabel(activity.actorId)} ·{' '}
                      {new Date(activity.createdAt).toLocaleString()}
                    </p>
                  </li>
                ))}
              </ol>
            )}
          </section>
        </div>
      </aside>
    </div>
  );
}
