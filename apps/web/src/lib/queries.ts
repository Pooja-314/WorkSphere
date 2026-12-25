import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiClient } from './apiClient';
import type { MemberDto, PaginationMeta, ProjectDto } from './types';

const PAGE = 100;

/** Reads every page, so a long list is never cut short without saying so. */
export async function getAll<K extends string, T>(path: string, key: K): Promise<Record<K, T[]>> {
  type Page = Record<K, T[]> & { pagination?: PaginationMeta };
  const separator = path.includes('?') ? '&' : '?';
  const first = await apiClient.get<Page>(`${path}${separator}limit=${PAGE}`);
  const items = [...(first[key] ?? [])];
  const total = first.pagination?.total ?? items.length;
  for (let offset = PAGE; offset < total; offset += PAGE) {
    const next = await apiClient.get<Page>(`${path}${separator}limit=${PAGE}&offset=${offset}`);
    items.push(...(next[key] ?? []));
  }
  return { [key]: items } as Record<K, T[]>;
}

export function useMembers(orgId: string | undefined | null) {
  const query = useQuery({
    queryKey: ['organization-members', orgId],
    queryFn: () => apiClient.get<{ members: MemberDto[] }>(`/organizations/${orgId}/members`),
    enabled: Boolean(orgId),
  });
  const members = useMemo(() => query.data?.members ?? [], [query.data]);
  const names = useMemo(() => new Map(members.map((m) => [m.userId, m.fullName])), [members]);
  return {
    ...query,
    members,
    activeMembers: useMemo(() => members.filter((m) => m.isActive), [members]),
    /** People keep their comments and history after they leave, but not their name here. */
    nameOf: (userId: string | null | undefined): string => {
      if (!userId) return 'System';
      return names.get(userId) ?? (query.isSuccess ? 'Former member' : '…');
    },
  };
}

/** Projects for pickers and labels. The Projects page does its own searching and paging. */
export function useProjectOptions(orgId: string | undefined | null) {
  const query = useQuery({
    queryKey: ['projects', orgId, 'options'],
    queryFn: () => getAll<'projects', ProjectDto>(`/organizations/${orgId}/projects`, 'projects'),
    enabled: Boolean(orgId),
  });
  const projects = useMemo(() => query.data?.projects ?? [], [query.data]);
  const names = useMemo(() => new Map(projects.map((p) => [p.id, p.name])), [projects]);
  return { ...query, projects, names };
}
