'use client';

import React from 'react';
import Link from 'next/link';
import { InvitationsSection } from '@/components/organization/InvitationsSection';
import { MembersSection } from '@/components/organization/MembersSection';
import { SettingsSection } from '@/components/organization/SettingsSection';
import { TeamsSection } from '@/components/organization/TeamsSection';
import { EmptyState } from '@/components/StateViews';
import { buttonClass, PageHeader, Panel } from '@/components/ui';
import { useAuth } from '@/lib/authContext';
import { canManageTeams } from '@/lib/rbac';

export default function OrganizationPage() {
  const { activeOrganization, activeRole } = useAuth();
  const orgId = activeOrganization?.id;
  const isOwner = activeRole === 'OWNER';

  return (
    <div className="space-y-6">
      <PageHeader title="People and teams" object="organization" />
      {orgId ? (
        <>
          <MembersSection orgId={orgId} isOwner={isOwner} />
          {isOwner && <InvitationsSection orgId={orgId} />}
          <TeamsSection orgId={orgId} canManage={canManageTeams(activeRole)} />
          <SettingsSection orgId={orgId} isOwner={isOwner} />
        </>
      ) : (
        <Panel>
          <EmptyState
            title="No active organization"
            description="Create your first organization to invite people and set up teams."
            action={
              <Link href="/organizations/new" className={buttonClass()}>
                Create organization
              </Link>
            }
          />
        </Panel>
      )}
    </div>
  );
}
