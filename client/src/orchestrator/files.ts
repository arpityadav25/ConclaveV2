import { db } from '@/db';
import type { FileScope, ProjectFileRecord } from '@/db/types';
import {
  MAX_UPLOAD_BYTES,
  classifyFileKind,
  formatBytes,
  truncateExtractedText,
  type SupportedFileKind,
} from './fileUtils';

export {
  FILE_INPUT_ACCEPT,
  MAX_EXTRACTED_CHARS,
  MAX_UPLOAD_BYTES,
  classifyFileKind,
  formatBytes,
  selectRelevantFileExcerpt,
  truncateExtractedText,
} from './fileUtils';

async function extractPdfText(arrayBuffer: ArrayBuffer): Promise<{
  text: string;
  pageCount: number;
}> {
  const pdfjs = await import('pdfjs-dist');
  const workerModule = await import('pdfjs-dist/build/pdf.worker.min.mjs?url');
  pdfjs.GlobalWorkerOptions.workerSrc = workerModule.default;

  const loadingTask = pdfjs.getDocument({ data: new Uint8Array(arrayBuffer.slice(0)) });
  const doc = await loadingTask.promise;
  const pages: string[] = [];

  for (let pageNum = 1; pageNum <= doc.numPages; pageNum += 1) {
    const page = await doc.getPage(pageNum);
    const content = await page.getTextContent();
    const strings = content.items
      .map((item) => ('str' in item ? item.str : ''))
      .filter(Boolean);
    const joined = strings.join(' ').replace(/\s+/g, ' ').trim();
    if (joined) {
      pages.push(`[Page ${pageNum}]\n${joined}`);
    }
  }

  const pageCount = doc.numPages;
  await loadingTask.destroy();
  return {
    text: pages.join('\n\n'),
    pageCount,
  };
}

async function extractDocxText(arrayBuffer: ArrayBuffer): Promise<string> {
  const mammoth = await import('mammoth/mammoth.browser');
  const result = await mammoth.extractRawText({ arrayBuffer: arrayBuffer.slice(0) });
  return (result.value || '').trim();
}

async function extractTextByKind(
  file: File,
  kind: SupportedFileKind,
  arrayBuffer: ArrayBuffer
): Promise<{
  status: 'ready' | 'empty' | 'failed';
  text: string;
  truncated: boolean;
  error: string | null;
}> {
  try {
    let rawText = '';

    if (kind === 'pdf') {
      const { text } = await extractPdfText(arrayBuffer);
      if (!text.trim()) {
        return {
          status: 'empty',
          text: '',
          truncated: false,
          error:
            'No extractable text was found in this PDF. It may be a scanned/image-only document (OCR is not supported).',
        };
      }
      rawText = text;
    } else if (kind === 'docx') {
      rawText = await extractDocxText(arrayBuffer);
      if (!rawText.trim()) {
        return {
          status: 'empty',
          text: '',
          truncated: false,
          error: 'No readable text was found in this DOCX document.',
        };
      }
    } else if (kind === 'json') {
      const text = new TextDecoder('utf-8', { fatal: false }).decode(arrayBuffer);
      try {
        const parsed = JSON.parse(text);
        rawText = JSON.stringify(parsed, null, 2);
      } catch (parseErr) {
        return {
          status: 'failed',
          text: '',
          truncated: false,
          error: `Invalid JSON file: ${parseErr instanceof Error ? parseErr.message : 'parse error'}.`,
        };
      }
    } else {
      rawText = new TextDecoder('utf-8', { fatal: false }).decode(arrayBuffer);
      if (!rawText.trim()) {
        return {
          status: 'empty',
          text: '',
          truncated: false,
          error: 'File appears to be empty.',
        };
      }
    }

    const { text, truncated } = truncateExtractedText(rawText);
    return {
      status: 'ready',
      text,
      truncated,
      error: null,
    };
  } catch (err) {
    return {
      status: 'failed',
      text: '',
      truncated: false,
      error: err instanceof Error ? err.message : 'Could not extract text from file.',
    };
  }
}

export async function listProjectFiles(projectId: string): Promise<ProjectFileRecord[]> {
  const rows = await db.project_files.where('project_id').equals(projectId).toArray();
  return rows.sort((a, b) => b.created_at - a.created_at);
}

export async function ingestUploadedFile(
  projectId: string,
  file: File,
  scope: FileScope
): Promise<ProjectFileRecord> {
  const kind = classifyFileKind(file.name, file.type);
  const now = Date.now();
  const id = `file-${crypto.randomUUID()}`;

  if (!kind) {
    throw new Error(
      `"${file.name}" is not a supported file type. Supported: PDF, TXT, MD, DOCX, CSV, JSON, and common source code files.`
    );
  }

  if (file.size > MAX_UPLOAD_BYTES) {
    throw new Error(
      `"${file.name}" (${formatBytes(file.size)}) exceeds the ${formatBytes(MAX_UPLOAD_BYTES)} local upload limit.`
    );
  }

  const arrayBuffer = await file.arrayBuffer();
  const extracted = await extractTextByKind(file, kind, arrayBuffer);

  const record: ProjectFileRecord = {
    id,
    project_id: projectId,
    filename: file.name,
    mime_type: file.type || (kind === 'pdf' ? 'application/pdf' : 'text/plain'),
    size: file.size,
    scope,
    extraction_status: extracted.status,
    extraction_error: extracted.error,
    extracted_text: extracted.text,
    truncated: extracted.truncated,
    file_data: arrayBuffer,
    created_at: now,
    updated_at: now,
  };

  await db.project_files.put(record);
  return record;
}

/**
 * Deletes a file explicitly requested by the user and strips its ID from any
 * message attachment references in the same project.
 */
export async function deleteProjectFileExplicitly(fileId: string): Promise<void> {
  const file = await db.project_files.get(fileId);
  if (!file) return;

  await db.transaction('rw', [db.project_files, db.messages], async () => {
    const msgs = await db.messages.where('project_id').equals(file.project_id).toArray();
    for (const msg of msgs) {
      if (msg.attachment_ids.includes(fileId)) {
        await db.messages.update(msg.id, {
          attachment_ids: msg.attachment_ids.filter((id) => id !== fileId),
        });
      }
    }
    await db.project_files.delete(fileId);
  });
}

/**
 * Promotes a chat attachment to a persistent project reference file.
 */
export async function promoteAttachmentToProjectFile(fileId: string): Promise<void> {
  await db.project_files.update(fileId, {
    scope: 'project',
    updated_at: Date.now(),
  });
}

/**
 * Removes message-specific attachment files ONLY when no surviving message
 * references them. Persistent project reference files (`scope === 'project'`)
 * are NEVER deleted by this helper.
 */
export async function garbageCollectUnreferencedAttachments(
  projectId?: string
): Promise<{ deletedCount: number; freedBytes: number }> {
  return db.transaction('rw', [db.messages, db.project_files], async () => {
    const allMessages = projectId
      ? await db.messages.where('project_id').equals(projectId).toArray()
      : await db.messages.toArray();

    const referencedIds = new Set<string>();
    for (const msg of allMessages) {
      for (const id of msg.attachment_ids || []) {
        referencedIds.add(id);
      }
    }

    const candidateFiles = projectId
      ? await db.project_files.where('project_id').equals(projectId).toArray()
      : await db.project_files.toArray();

    const orphans = candidateFiles.filter(
      (f) => f.scope === 'attachment' && !referencedIds.has(f.id)
    );

    if (orphans.length === 0) {
      return { deletedCount: 0, freedBytes: 0 };
    }

    const freedBytes = orphans.reduce((sum, orphan) => sum + (orphan.size || 0), 0);
    await db.project_files.bulkDelete(orphans.map((orphan) => orphan.id));

    return { deletedCount: orphans.length, freedBytes };
  });
}
