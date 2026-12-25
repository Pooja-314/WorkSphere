'use client';

import React, { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, Paperclip, Pencil, Plus, Trash2, X } from 'lucide-react';
import { z } from 'zod';
import { ConflictBanner } from '@/components/ConflictBanner';
import { AttachmentThumb } from '@/components/AttachmentThumb';
import { PersonToken } from '@/components/PersonToken';
import { StatusTrack } from '@/components/StatusTrack';
import { ErrorState, FormError, LoadingState, StatusBadge } from '@/components/StateViews';
import {
  Button,
  ConfirmButton,
  Dialog,
  Field,
  IconButton,
  Input,
  Select,
  Textarea,
  useDialogClose,
} from '@/components/ui';
import { describeActivity, type TaskActivityDto } from '@/lib/activity';
import { apiClient, isConcurrencyConflict } from '@/lib/apiClient';
import {
  errorMessage,
  formatDate,
  formatDateTime,
  fromDateInput,
  humanize,
  toDateInput,
} from '@/lib/format';
import { getAll, useMembers } from '@/lib/queries';
import { TASK_STATUSES } from '@/lib/taskFilterPersistence';
import { TASK_PRIORITIES, type MilestoneDto, type TaskDto } from '@/lib/types';

export type { TaskActivityDto };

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

type TaskPatch = Partial<
  Pick<
    TaskDto,
    'title' | 'description' | 'status' | 'priority' | 'assigneeId' | 'milestoneId' | 'dueDate'
  >
>;

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const ACCEPTED_FILES = '.pdf,.png,.jpg,.jpeg,.webp,.txt,.csv,.json,.docx,.xlsx';

const titleSchema = z
  .string()
  .trim()
  .min(1, 'Task title is required')
  .max(200, 'Title is too long');
const subtaskSchema = z
  .string()
  .trim()
  .min(1, 'Subtask title is required')
  .max(200, 'Subtask title is too long');
const commentSchema = z
  .string()
  .trim()
  .min(1, 'Comment cannot be empty')
  .max(5000, 'Comment is too long');

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface TaskDetailPanelProps {
  orgId: string;
  projectId: string;
  projectName?: string;
  task: TaskDto;
  canWrite: boolean;
  currentUserId: string | null;
  onClose: () => void;
  onTaskUpdated: (updatedTask?: TaskDto) => void;
  onSelectTask: (taskId: string) => void;
}

function CloseButton() {
  const close = useDialogClose();
  return (
    <IconButton label="Close task details" onClick={close}>
      <X className="h-5 w-5" aria-hidden={true} />
    </IconButton>
  );
}

function Section({
  title,
  count,
  children,
}: {
  title: string;
  count?: number;
  children: React.ReactNode;
}) {
  return (
    <section aria-label={title} className="space-y-3 border-t border-line pt-5">
      <h3 className="font-semibold">
        {title}
        {count !== undefined && <span className="ml-2 font-normal text-ink-3">{count}</span>}
      </h3>
      {children}
    </section>
  );
}

export function TaskDetailPanel({
  orgId,
  projectId,
  projectName,
  task,
  canWrite,
  currentUserId,
  onClose,
  onTaskUpdated,
  onSelectTask,
}: TaskDetailPanelProps) {
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const base = `/organizations/${orgId}/tasks/${task.id}`;

  const [conflict, setConflict] = useState<{ message: string; requestId: string | null } | null>(
    null,
  );
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(task.title);
  const [description, setDescription] = useState(task.description ?? '');
  const [subtaskTitle, setSubtaskTitle] = useState('');
  const [subtaskError, setSubtaskError] = useState<string | null>(null);
  const [commentBody, setCommentBody] = useState('');
  const [commentError, setCommentError] = useState<string | null>(null);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);

  const { activeMembers, nameOf } = useMembers(orgId);

  const milestones = useQuery({
    queryKey: ['milestones', orgId, projectId],
    queryFn: () =>
      getAll<'milestones', MilestoneDto>(
        `/organizations/${orgId}/projects/${projectId}/milestones`,
        'milestones',
      ),
  });
  // Asked for by parent, so subtasks show even when the list behind is filtered or paged
  const subtasks = useQuery({
    queryKey: ['tasks', orgId, 'subtasks', task.id],
    queryFn: () =>
      getAll<'tasks', TaskDto>(`/organizations/${orgId}/tasks?parentTaskId=${task.id}`, 'tasks'),
  });
  const comments = useQuery({
    queryKey: ['task-comments', orgId, task.id],
    queryFn: () => getAll<'comments', CommentDto>(`${base}/comments`, 'comments'),
  });
  const attachments = useQuery({
    queryKey: ['task-attachments', orgId, task.id],
    queryFn: () => getAll<'attachments', AttachmentDto>(`${base}/attachments`, 'attachments'),
  });
  const activities = useQuery({
    queryKey: ['task-activities', orgId, task.id],
    queryFn: () => apiClient.get<{ activities: TaskActivityDto[] }>(`${base}/activities?limit=50`),
  });

  const refresh = (...keys: string[]) =>
    Promise.all(
      [...keys, 'task-activities'].map((key) =>
        queryClient.invalidateQueries({ queryKey: [key, orgId, task.id] }),
      ),
    );

  const update = useMutation({
    mutationFn: (patch: TaskPatch) =>
      apiClient.patch<{ task: TaskDto }>(base, { version: task.version, ...patch }),
    onSuccess: async (res) => {
      setConflict(null);
      setFieldError(null);
      setEditing(false);
      onTaskUpdated(res.task);
      await refresh();
    },
    onError: (err) => {
      if (isConcurrencyConflict(err)) {
        setConflict({ message: err.message, requestId: err.requestId });
        setFieldError(null);
      } else {
        setFieldError(errorMessage(err, 'The change could not be saved.'));
      }
    },
  });

  const createSubtask = useMutation({
    mutationFn: (newTitle: string) =>
      apiClient.post<{ task: TaskDto }>(`/organizations/${orgId}/projects/${projectId}/tasks`, {
        title: newTitle,
        priority: 'MEDIUM',
        parentTaskId: task.id,
      }),
    onSuccess: async (res) => {
      setSubtaskTitle('');
      onTaskUpdated(res.task);
      await refresh();
    },
    onError: (err) => setSubtaskError(errorMessage(err, 'Failed to create subtask')),
  });

  const createComment = useMutation({
    mutationFn: (body: string) => apiClient.post(`${base}/comments`, { body }),
    onSuccess: async () => {
      setCommentBody('');
      await refresh('task-comments');
    },
    onError: (err) => setCommentError(errorMessage(err, 'Failed to add comment')),
  });

  const deleteComment = useMutation({
    mutationFn: (id: string) => apiClient.delete(`/organizations/${orgId}/comments/${id}`),
    onSuccess: () => refresh('task-comments'),
  });

  const uploadFile = useMutation({
    mutationFn: (file: File) => apiClient.uploadFile(`${base}/attachments`, file),
    onSuccess: () => refresh('task-attachments'),
    onError: (err) => setAttachmentError(errorMessage(err, 'Failed to upload file')),
    onSettled: () => {
      if (fileInputRef.current) fileInputRef.current.value = '';
    },
  });

  const downloadFile = useMutation({
    mutationFn: async (attachment: AttachmentDto) => {
      const blob = await apiClient.downloadBlob(
        `/organizations/${orgId}/attachments/${attachment.id}/download`,
      );
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = attachment.fileName;
      link.click();
      URL.revokeObjectURL(objectUrl);
    },
    onError: (err) => setAttachmentError(errorMessage(err, 'Failed to download file')),
  });

  const deleteFile = useMutation({
    mutationFn: (id: string) => apiClient.delete(`/organizations/${orgId}/attachments/${id}`),
    onSuccess: () => refresh('task-attachments'),
    onError: (err) => setAttachmentError(errorMessage(err, 'Failed to delete file')),
  });

  const submitDetails = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = titleSchema.safeParse(title);
    if (!parsed.success) {
      setFieldError(parsed.error.issues[0]!.message);
      return;
    }
    update.mutate({ title: parsed.data, description: description.trim() || null });
  };

  const submitSubtask = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = subtaskSchema.safeParse(subtaskTitle);
    setSubtaskError(parsed.success ? null : parsed.error.issues[0]!.message);
    if (parsed.success) createSubtask.mutate(parsed.data);
  };

  const submitComment = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = commentSchema.safeParse(commentBody);
    setCommentError(parsed.success ? null : parsed.error.issues[0]!.message);
    if (parsed.success) createComment.mutate(parsed.data);
  };

  const chooseFile = (file: File | undefined) => {
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) {
      setAttachmentError(`Files can be up to 10 MB. This one is ${formatBytes(file.size)}.`);
      return;
    }
    setAttachmentError(null);
    uploadFile.mutate(file);
  };

  const milestoneList = milestones.data?.milestones ?? [];
  const subtaskList = subtasks.data?.tasks ?? [];
  const commentList = comments.data?.comments ?? [];
  const fileList = attachments.data?.attachments ?? [];
  const activityList = activities.data?.activities ?? [];
  const locked = !canWrite || update.isPending;
  const hasDraft = editing || commentBody.trim() !== '' || subtaskTitle.trim() !== '';
  const loadError = subtasks.error ?? comments.error ?? attachments.error ?? activities.error;

  return (
    <Dialog label="Task details" shape="right" onClose={onClose} dismissOnBackdrop={!hasDraft}>
      <div className="sticky top-0 z-10 flex items-center justify-between gap-4 border-b border-line bg-surface py-2 pl-5 pr-2">
        <p className="truncate text-ink-2">{projectName ?? 'Task'}</p>
        <CloseButton />
      </div>

      <div className="space-y-6 p-5">
        {conflict && (
          <ConflictBanner
            taskTitle={task.title}
            expectedVersion={task.version}
            message={conflict.message}
            requestId={conflict.requestId}
            onReload={() => {
              setConflict(null);
              onTaskUpdated();
            }}
            onDismiss={() => setConflict(null)}
          />
        )}

        {editing ? (
          <form onSubmit={submitDetails} className="space-y-4">
            <Field label="Title">
              <Input value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} />
            </Field>
            <Field label="Description">
              <Textarea
                rows={6}
                value={description}
                maxLength={5000}
                onChange={(e) => setDescription(e.target.value)}
              />
            </Field>
            <div className="flex gap-2">
              <Button type="submit" size="sm" pending={update.isPending}>
                Save
              </Button>
              <Button variant="secondary" size="sm" onClick={() => setEditing(false)}>
                Cancel
              </Button>
            </div>
          </form>
        ) : (
          <div>
            <div className="flex items-start justify-between gap-3">
              <h2 className="min-w-0 break-words text-xl font-semibold">{task.title}</h2>
              {canWrite && (
                <IconButton
                  label="Edit title and description"
                  onClick={() => {
                    setTitle(task.title);
                    setDescription(task.description ?? '');
                    setFieldError(null);
                    setEditing(true);
                  }}
                >
                  <Pencil className="h-4 w-4" aria-hidden={true} />
                </IconButton>
              )}
            </div>
            {task.description ? (
              <p className="mt-2 max-w-prose whitespace-pre-wrap break-words text-ink-2">
                {task.description}
              </p>
            ) : (
              <p className="mt-2 text-ink-3">No description</p>
            )}
          </div>
        )}
        <FormError>{fieldError}</FormError>

        <StatusTrack status={task.status} />

        <section aria-label="Task fields" className="grid gap-4 sm:grid-cols-2">
          <Field label="Status">
            <Select
              className="w-full"
              value={task.status}
              disabled={locked}
              onChange={(e) => update.mutate({ status: e.target.value as TaskDto['status'] })}
            >
              {TASK_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {humanize(s)}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Priority">
            <Select
              className="w-full"
              value={task.priority}
              disabled={locked}
              onChange={(e) => update.mutate({ priority: e.target.value as TaskDto['priority'] })}
            >
              {TASK_PRIORITIES.map((p) => (
                <option key={p} value={p}>
                  {humanize(p)}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Assignee">
            <Select
              className="w-full"
              value={task.assigneeId ?? ''}
              disabled={locked}
              onChange={(e) => update.mutate({ assigneeId: e.target.value || null })}
            >
              <option value="">Unassigned</option>
              {activeMembers.map((m) => (
                <option key={m.userId} value={m.userId}>
                  {m.fullName}
                </option>
              ))}
              {task.assigneeId && !activeMembers.some((m) => m.userId === task.assigneeId) && (
                <option value={task.assigneeId}>{nameOf(task.assigneeId)}</option>
              )}
            </Select>
          </Field>
          <Field label="Due date">
            {/* Saved when the field is left: typing a date passes through many wrong ones */}
            <Input
              key={task.dueDate}
              type="date"
              defaultValue={toDateInput(task.dueDate)}
              disabled={locked}
              onBlur={(e) => {
                if (e.target.validity.valid && e.target.value !== toDateInput(task.dueDate)) {
                  update.mutate({ dueDate: fromDateInput(e.target.value) });
                }
              }}
            />
          </Field>
          <Field label="Milestone">
            <Select
              className="w-full"
              value={task.milestoneId ?? ''}
              disabled={locked}
              onChange={(e) => update.mutate({ milestoneId: e.target.value || null })}
            >
              <option value="">None</option>
              {milestoneList.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.title}
                </option>
              ))}
            </Select>
          </Field>
          {task.parentTaskId && (
            <div>
              <p className="mb-1 font-medium">Part of</p>
              <Button variant="secondary" onClick={() => onSelectTask(task.parentTaskId!)}>
                Open parent task
              </Button>
            </div>
          )}
        </section>

        {loadError && (
          <ErrorState
            title="Part of this task could not be loaded"
            message={errorMessage(loadError, 'Try again in a moment.')}
            onRetry={() =>
              void Promise.all(
                [subtasks, comments, attachments, activities].map((q) => q.refetch()),
              )
            }
          />
        )}

        <Section title="Subtasks" count={subtasks.data && subtaskList.length}>
          {subtasks.isPending ? (
            <LoadingState label="Loading subtasks..." rows={1} />
          ) : (
            subtaskList.length > 0 && (
              <ul className="well divide-y divide-line">
                {subtaskList.map((sub) => (
                  <li key={sub.id} className="flex items-center justify-between gap-3 px-3 py-2">
                    <button
                      type="button"
                      onClick={() => onSelectTask(sub.id)}
                      className="min-w-0 truncate rounded-sm text-left font-medium hover:underline"
                    >
                      {sub.title}
                    </button>
                    <StatusBadge value={sub.status} />
                  </li>
                ))}
              </ul>
            )
          )}
          {canWrite ? (
            <form onSubmit={submitSubtask} className="flex gap-2">
              <Input
                aria-label="New subtask title"
                value={subtaskTitle}
                maxLength={200}
                onChange={(e) => setSubtaskTitle(e.target.value)}
                placeholder="Add a subtask"
              />
              <Button type="submit" variant="secondary" pending={createSubtask.isPending}>
                <Plus className="h-4 w-4" aria-hidden={true} />
                Add subtask
              </Button>
            </form>
          ) : (
            subtaskList.length === 0 && <p className="text-ink-3">No subtasks</p>
          )}
          <FormError>{subtaskError}</FormError>
        </Section>

        <Section title="Attachments" count={attachments.data && fileList.length}>
          {attachments.isPending ? (
            <LoadingState label="Loading attachments..." rows={1} />
          ) : (
            fileList.length > 0 && (
              <ul className="well divide-y divide-line">
                {fileList.map((file) => (
                  <li key={file.id} className="flex items-center gap-3 py-2 pl-2.5 pr-1">
                    <AttachmentThumb orgId={orgId} file={file} />
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-medium" title={file.fileName}>
                        {file.fileName}
                      </p>
                      <p className="text-xs text-ink-3">
                        {formatBytes(file.sizeBytes)}, added by {nameOf(file.uploadedById)}
                      </p>
                    </div>
                    <IconButton
                      label={`Download ${file.fileName}`}
                      disabled={downloadFile.isPending}
                      onClick={() => {
                        setAttachmentError(null);
                        downloadFile.mutate(file);
                      }}
                    >
                      <Download className="h-4 w-4" aria-hidden={true} />
                    </IconButton>
                    {canWrite && (
                      <ConfirmButton
                        iconLabel={`Delete attachment ${file.fileName}`}
                        title="Delete this file?"
                        message={`${file.fileName} will be deleted for everyone. This cannot be undone.`}
                        confirmLabel="Delete file"
                        disabled={deleteFile.isPending}
                        onConfirm={() => deleteFile.mutate(file.id)}
                      >
                        <Trash2 className="h-4 w-4" aria-hidden={true} />
                      </ConfirmButton>
                    )}
                  </li>
                ))}
              </ul>
            )
          )}
          {canWrite ? (
            <div className="flex flex-wrap items-center gap-3">
              <input
                ref={fileInputRef}
                type="file"
                aria-label="Upload attachment"
                accept={ACCEPTED_FILES}
                tabIndex={-1}
                onChange={(e) => chooseFile(e.target.files?.[0])}
                className="sr-only"
              />
              <Button
                variant="secondary"
                pending={uploadFile.isPending}
                onClick={() => fileInputRef.current?.click()}
              >
                <Paperclip className="h-4 w-4" aria-hidden={true} />
                {uploadFile.isPending ? 'Uploading' : 'Attach a file'}
              </Button>
              <span className="text-xs text-ink-3">
                PDF, image, text, CSV, JSON, Word or Excel, up to 10 MB
              </span>
            </div>
          ) : (
            fileList.length === 0 && <p className="text-ink-3">No attachments</p>
          )}
          <FormError>{attachmentError}</FormError>
        </Section>

        <Section title="Comments" count={comments.data && commentList.length}>
          {comments.isPending ? (
            <LoadingState label="Loading comments..." rows={2} />
          ) : (
            <ul className="space-y-4">
              {commentList.map((comment) => (
                <li key={comment.id} className="flex gap-3">
                  <PersonToken name={nameOf(comment.authorId)} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <p>
                        <span className="font-medium">{nameOf(comment.authorId)}</span>{' '}
                        <span className="text-xs text-ink-3">
                          {formatDateTime(comment.createdAt)}
                        </span>
                      </p>
                      {canWrite && comment.authorId === currentUserId && (
                        <ConfirmButton
                          iconLabel="Delete your comment"
                          title="Delete this comment?"
                          message="It will be removed for everyone."
                          confirmLabel="Delete comment"
                          disabled={deleteComment.isPending}
                          onConfirm={() => deleteComment.mutate(comment.id)}
                        >
                          <Trash2 className="h-4 w-4" aria-hidden={true} />
                        </ConfirmButton>
                      )}
                    </div>
                    <p className="max-w-prose whitespace-pre-wrap break-words text-ink-2">
                      {comment.body}
                    </p>
                  </div>
                </li>
              ))}
              {commentList.length === 0 && !canWrite && <li className="text-ink-3">No comments</li>}
            </ul>
          )}
          {canWrite && (
            <form onSubmit={submitComment} className="space-y-2">
              <Textarea
                rows={2}
                aria-label="New comment"
                value={commentBody}
                maxLength={5000}
                onChange={(e) => setCommentBody(e.target.value)}
                placeholder="Write a comment"
              />
              <Button type="submit" variant="secondary" pending={createComment.isPending}>
                Post comment
              </Button>
            </form>
          )}
          <FormError>{commentError}</FormError>
        </Section>

        <Section title="History">
          {activities.isPending ? (
            <LoadingState label="Loading activity history..." rows={2} />
          ) : (
            <ol className="space-y-2">
              {activityList.map((activity) => (
                <li key={activity.id}>
                  <span className="font-medium">{nameOf(activity.actorId)}</span>{' '}
                  {describeActivity(activity, nameOf)}{' '}
                  <span className="text-xs text-ink-3">{formatDateTime(activity.createdAt)}</span>
                </li>
              ))}
              {activityList.length === 0 && <li className="text-ink-3">No changes recorded yet</li>}
            </ol>
          )}
          <p className="text-xs text-ink-3">
            Created {formatDate(task.createdAt)}, version {task.version}
          </p>
        </Section>
      </div>
    </Dialog>
  );
}
