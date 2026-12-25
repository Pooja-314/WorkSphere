import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import WorkflowsPage from '@/app/(dashboard)/workflows/page';
import { apiClient } from '@/lib/apiClient';
import { useAuth, type AuthContextValue } from '@/lib/authContext';

vi.mock('@/lib/authContext', () => ({ useAuth: vi.fn() }));

describe('Workflow rule form', () => {
  beforeEach(() => {
    vi.mocked(useAuth).mockReturnValue({
      activeOrganization: { id: 'org-1', name: 'Acme', slug: 'acme', role: 'OWNER' },
      activeRole: 'OWNER',
    } as unknown as AuthContextValue);
    vi.spyOn(apiClient, 'get').mockImplementation(async (path) => {
      if (path.includes('/members')) {
        return {
          members: [{ id: 'm', userId: 'u-1', fullName: 'Bob Member', isActive: true }],
        };
      }
      return path.includes('/projects') ? { projects: [] } : { workflows: [] };
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <WorkflowsPage />
      </QueryClientProvider>,
    );
  });
  afterEach(() => vi.restoreAllMocks());

  it('sends the web address the person typed, and refuses to save without one', async () => {
    const post = vi.spyOn(apiClient, 'post').mockResolvedValue({});
    await userEvent.type(screen.getByLabelText('Workflow rule name'), 'Ping the on-call tool');
    await userEvent.selectOptions(screen.getByLabelText('Action type'), 'DISPATCH_WEBHOOK');
    await userEvent.click(screen.getByRole('button', { name: 'Create rule' }));
    expect(screen.getByText(/Enter a full web address/)).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();

    await userEvent.type(screen.getByLabelText('Web address'), 'https://hooks.acme.test/in');
    await userEvent.click(screen.getByRole('button', { name: 'Create rule' }));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith(
        '/organizations/org-1/workflows',
        expect.objectContaining({
          actionConfig: {
            targetUrl: 'https://hooks.acme.test/in',
            eventName: 'workflow.triggered',
          },
        }),
      ),
    );
  });

  it('builds conditions and an assignment', async () => {
    const post = vi.spyOn(apiClient, 'post').mockResolvedValue({});
    await userEvent.type(screen.getByLabelText('Workflow rule name'), 'Urgent to Bob');
    await userEvent.selectOptions(screen.getByLabelText('Trigger type'), 'TASK_CREATED');
    await userEvent.selectOptions(screen.getByLabelText('Only with priority'), 'URGENT');
    await userEvent.selectOptions(screen.getByLabelText('Action type'), 'ASSIGN_USER');
    await screen.findByRole('option', { name: 'Bob Member' });
    await userEvent.selectOptions(screen.getByLabelText('Assign to'), 'u-1');
    await userEvent.click(screen.getByRole('button', { name: 'Create rule' }));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith(
        '/organizations/org-1/workflows',
        expect.objectContaining({
          triggerType: 'TASK_CREATED',
          conditions: {
            match: 'ALL',
            rules: [{ field: 'priority', operator: 'eq', value: 'URGENT' }],
          },
          actionType: 'ASSIGN_USER',
          actionConfig: { assigneeId: 'u-1' },
        }),
      ),
    );
  });
});
