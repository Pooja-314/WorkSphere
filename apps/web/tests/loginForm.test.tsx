import React from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { LoginForm } from '@/components/LoginForm';
import { ApiError } from '@/lib/apiClient';

describe('LoginForm', () => {
  it('shows validation errors for invalid email and empty password without calling submit', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockResolvedValue(undefined);

    render(<LoginForm onSubmitCredentials={onSubmit} />);

    await user.type(screen.getByLabelText(/work email/i), 'not-an-email');
    await user.click(screen.getByRole('button', { name: /sign in/i }));

    expect(screen.getByText(/please enter a valid email address/i)).toBeInTheDocument();
    expect(screen.getByText(/password is required/i)).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('submits valid credentials and surfaces structured ApiError feedback with Request ID', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockRejectedValue(
      new ApiError({
        status: 401,
        code: 'INVALID_CREDENTIALS',
        message: 'Invalid email or password',
        requestId: 'req-abc-123',
      }),
    );

    render(<LoginForm onSubmitCredentials={onSubmit} />);

    await user.type(screen.getByLabelText(/work email/i), 'owner@acme.test');
    await user.type(screen.getByLabelText(/password/i), 'SuperSecretPassword123!');
    await user.click(screen.getByRole('button', { name: /sign in/i }));

    expect(onSubmit).toHaveBeenCalledWith('owner@acme.test', 'SuperSecretPassword123!');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Invalid email or password');
    expect(alert).toHaveTextContent('req-abc-123');
  });
});
