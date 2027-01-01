import { z } from 'zod';

export const taskCommentsParamsSchema = z.object({
  taskId: z.string().uuid('Invalid taskId'),
});

export const commentIdParamsSchema = z.object({
  commentId: z.string().uuid('Invalid commentId'),
});

export const createCommentBodySchema = z
  .object({
    body: z
      .string()
      .trim()
      .min(1, 'Comment body is required')
      .max(5000, 'Comment body is too long'),
  })
  .strict();

export const updateCommentBodySchema = z
  .object({
    body: z
      .string()
      .trim()
      .min(1, 'Comment body is required')
      .max(5000, 'Comment body is too long'),
  })
  .strict();

export const listCommentsQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(25),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

export type CreateCommentBody = z.infer<typeof createCommentBodySchema>;
export type UpdateCommentBody = z.infer<typeof updateCommentBodySchema>;
export type ListCommentsQuery = z.infer<typeof listCommentsQuerySchema>;

export interface CommentDto {
  id: string;
  organizationId: string;
  taskId: string;
  authorId: string;
  body: string;
  createdAt: string;
  updatedAt: string;
}
