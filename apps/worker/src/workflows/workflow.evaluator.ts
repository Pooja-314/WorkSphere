import { z } from 'zod';

const CONDITION_FIELDS = [
  'status',
  'priority',
  'projectId',
  'assigneeId',
  'newStatus',
  'previousStatus',
] as const;

const CONDITION_OPERATORS = ['eq', 'neq', 'in', 'is_null', 'is_not_null'] as const;

const conditionItemSchema = z
  .object({
    field: z.enum(CONDITION_FIELDS),
    operator: z.enum(CONDITION_OPERATORS),
    value: z.union([z.string().max(200), z.array(z.string().max(200)).min(1).max(20)]).optional(),
  })
  .strict();

const conditionsContainerSchema = z
  .object({
    match: z.enum(['ALL', 'ANY']).default('ALL'),
    rules: z.array(conditionItemSchema).max(10).default([]),
  })
  .strict();

export type WorkflowConditionContext = Record<
  (typeof CONDITION_FIELDS)[number],
  string | null | undefined
>;

/**
 * Pure, deterministic, zero-`eval` JSON condition evaluator.
 * Strictly evaluates only allowlisted fields and operators; invalid/malformed
 * stored conditions fail closed (`false`).
 */
export function evaluateWorkflowConditions(
  rawConditions: unknown,
  context: WorkflowConditionContext,
): boolean {
  const parsed = conditionsContainerSchema.safeParse(rawConditions);
  if (!parsed.success) {
    return false;
  }

  const { match, rules } = parsed.data;
  if (rules.length === 0) {
    return true;
  }

  const evaluateOne = (rule: z.infer<typeof conditionItemSchema>): boolean => {
    const actual = context[rule.field] ?? null;

    switch (rule.operator) {
      case 'is_null':
        return actual === null;
      case 'is_not_null':
        return actual !== null;
      case 'eq':
        return typeof rule.value === 'string' && actual === rule.value;
      case 'neq':
        return typeof rule.value === 'string' && actual !== rule.value;
      case 'in':
        return Array.isArray(rule.value) && actual !== null && rule.value.includes(actual);
      default:
        return false;
    }
  };

  return match === 'ALL' ? rules.every(evaluateOne) : rules.some(evaluateOne);
}
