'use client';

import React, { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiClient } from '@/lib/apiClient';

const PREVIEW_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
const PREVIEW_LIMIT = 3 * 1024 * 1024;

/** A small picture of an image, or a sheet with the file's ending on it for anything else. */
export function AttachmentThumb({
  orgId,
  file,
}: {
  orgId: string;
  file: { id: string; fileName: string; mimeType: string; sizeBytes: number };
}) {
  const isImage = PREVIEW_TYPES.includes(file.mimeType) && file.sizeBytes <= PREVIEW_LIMIT;
  const { data: blob } = useQuery({
    queryKey: ['attachment-preview', orgId, file.id],
    queryFn: () =>
      apiClient.downloadBlob(`/organizations/${orgId}/attachments/${file.id}/download`),
    enabled: isImage,
    staleTime: Infinity,
    retry: false,
  });
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!blob) return;
    const next = URL.createObjectURL(blob);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [blob]);

  const ending = file.fileName.includes('.') ? file.fileName.split('.').pop()! : 'file';
  return (
    <span
      aria-hidden="true"
      className="plate flex h-11 w-9 shrink-0 items-end justify-center overflow-hidden !rounded-[4px]"
    >
      {url ? (
        <img src={url} alt="" className="h-full w-full object-cover" />
      ) : (
        <span className="w-full bg-sunken py-1 text-center text-[10px] font-semibold uppercase leading-none text-ink-2">
          {ending.slice(0, 4)}
        </span>
      )}
    </span>
  );
}
