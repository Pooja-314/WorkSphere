import {
  ArrowRightLeft,
  Clock,
  MessageSquare,
  Paperclip,
  UserCheck,
  type LucideIcon,
} from 'lucide-react';

/** One picture per kind of notification. Anything newer than this list gets the bell. */
export const NOTICE_ICONS: Record<string, LucideIcon> = {
  TASK_ASSIGNED: UserCheck,
  TASK_STATUS_CHANGED: ArrowRightLeft,
  TASK_DUE_SOON: Clock,
  TASK_OVERDUE: Clock,
  COMMENT_ADDED: MessageSquare,
  ATTACHMENT_ADDED: Paperclip,
};
