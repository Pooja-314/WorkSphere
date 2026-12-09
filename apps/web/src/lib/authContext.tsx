'use client';

import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { apiClient } from './apiClient';
import type {
  CreateOrganizationInput,
  OrganizationRole,
  OrganizationSummary,
  SafeUser,
} from './types';

export interface AuthContextValue {
  user: SafeUser | null;
  organizations: OrganizationSummary[];
  activeOrganization: OrganizationSummary | null;
  activeRole: OrganizationRole | null;
  isLoading: boolean;
  isAuthenticated: boolean;
  login: (email: string, password: string) => Promise<void>;
  register: (fullName: string, email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  createOrganization: (input: CreateOrganizationInput) => Promise<OrganizationSummary>;
  switchOrganization: (organizationId: string) => Promise<void>;
  refreshSession: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

interface AuthResponse {
  user: SafeUser;
  accessToken: string;
}

interface OrganizationsResponse {
  organizations: OrganizationSummary[];
}

interface CreateOrganizationResponse {
  organization: OrganizationSummary;
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<SafeUser | null>(null);
  const [organizations, setOrganizations] = useState<OrganizationSummary[]>([]);
  const [activeOrgId, setActiveOrgId] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);

  const loadOrganizations = useCallback(async (preferredOrgId?: string | null) => {
    const res = await apiClient.get<OrganizationsResponse>('/organizations');
    const orgs = res.organizations ?? [];
    setOrganizations(orgs);
    setActiveOrgId((prev) => {
      const candidate = preferredOrgId ?? prev;
      if (candidate && orgs.some((o) => o.id === candidate)) {
        return candidate;
      }
      return orgs[0]?.id ?? null;
    });
  }, []);

  const refreshSession = useCallback(async () => {
    setIsLoading(true);
    try {
      const refreshed = await apiClient.post<AuthResponse>('/auth/refresh', undefined, {
        skipAuthRefresh: true,
      });
      apiClient.setAccessToken(refreshed.accessToken);
      setUser(refreshed.user);
      await loadOrganizations();
    } catch {
      apiClient.setAccessToken(null);
      setUser(null);
      setOrganizations([]);
      setActiveOrgId(null);
    } finally {
      setIsLoading(false);
    }
  }, [loadOrganizations]);

  useEffect(() => {
    apiClient.setOnUnauthorized(() => {
      setUser(null);
      setOrganizations([]);
      setActiveOrgId(null);
    });
    void refreshSession();
    return () => {
      apiClient.setOnUnauthorized(null);
    };
  }, [refreshSession]);

  const login = useCallback(
    async (email: string, password: string) => {
      const res = await apiClient.post<AuthResponse>(
        '/auth/login',
        { email, password },
        { skipAuthRefresh: true },
      );
      apiClient.setAccessToken(res.accessToken);
      setUser(res.user);
      await loadOrganizations();
    },
    [loadOrganizations],
  );

  const register = useCallback(
    async (fullName: string, email: string, password: string) => {
      const res = await apiClient.post<AuthResponse>(
        '/auth/register',
        { fullName, email, password },
        { skipAuthRefresh: true },
      );
      apiClient.setAccessToken(res.accessToken);
      setUser(res.user);
      await loadOrganizations();
    },
    [loadOrganizations],
  );

  const logout = useCallback(async () => {
    try {
      await apiClient.post('/auth/logout', undefined, { skipAuthRefresh: true });
    } finally {
      apiClient.setAccessToken(null);
      setUser(null);
      setOrganizations([]);
      setActiveOrgId(null);
    }
  }, []);

  const createOrganization = useCallback(
    async (input: CreateOrganizationInput): Promise<OrganizationSummary> => {
      const res = await apiClient.post<CreateOrganizationResponse>('/organizations', input);
      await loadOrganizations(res.organization.id);
      return res.organization;
    },
    [loadOrganizations],
  );

  const switchOrganization = useCallback(async (organizationId: string) => {
    await apiClient.post('/organizations/switch', { organizationId });
    setActiveOrgId(organizationId);
  }, []);

  const activeOrganization = useMemo(
    () => organizations.find((o) => o.id === activeOrgId) ?? organizations[0] ?? null,
    [organizations, activeOrgId],
  );

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      organizations,
      activeOrganization,
      activeRole: activeOrganization?.role ?? null,
      isLoading,
      isAuthenticated: Boolean(user),
      login,
      register,
      logout,
      createOrganization,
      switchOrganization,
      refreshSession,
    }),
    [
      user,
      organizations,
      activeOrganization,
      isLoading,
      login,
      register,
      logout,
      createOrganization,
      switchOrganization,
      refreshSession,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return ctx;
}
