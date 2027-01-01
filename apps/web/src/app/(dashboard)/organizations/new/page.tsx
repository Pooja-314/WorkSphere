'use client';

import React from 'react';
import { CreateOrganizationForm } from '@/components/CreateOrganizationForm';

export default function NewOrganizationPage() {
  return (
    <div className="py-2 sm:py-6">
      <CreateOrganizationForm />
    </div>
  );
}
