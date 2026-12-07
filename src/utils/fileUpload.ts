import type { AiAttachmentInput } from '../types/ai';

export const MAX_CHAT_FILE_BYTES = 15 * 1024 * 1024;
export const MAX_CHAT_ATTACHMENTS = 5;

export const ALL_DOCUMENT_ACCEPT =
  '.pdf,.doc,.docx,.ppt,.pptx,.xls,.xlsx,.odt,.ods,.odp,.rtf,.epub,.txt,.md,.markdown,.csv,.tsv,.tex,.bib,.zip,.png,.jpg,.jpeg,.webp,.gif,.svg,.py,.java,.ts,.tsx,.js,.jsx,.c,.cpp,.h,.hpp,.cs,.go,.rs,.rb,.php,.sh,.kt,.swift,.dart,.sql,.ipynb,.json,.yaml,.yml,.xml,.html,.css,.mp3,.wav,.m4a,.ogg';

export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const base64 = result.includes(',') ? result.split(',')[1] : result;
      resolve(base64);
    };
    reader.onerror = () => reject(new Error(`Gagal membaca file "${file.name}".`));
    reader.readAsDataURL(file);
  });
}

export async function prepareChatAttachments(
  files: FileList | File[],
  existingCount = 0
): Promise<{
  attachments: AiAttachmentInput[];
  warnings: string[];
}> {
  const fileArray = Array.from(files || []);
  const attachments: AiAttachmentInput[] = [];
  const warnings: string[] = [];

  const remainingSlots = Math.max(0, MAX_CHAT_ATTACHMENTS - existingCount);
  if (fileArray.length > remainingSlots) {
    warnings.push(
      `Maksimal ${MAX_CHAT_ATTACHMENTS} dokumen per pesan. ${fileArray.length - remainingSlots} file tambahan dilewati.`
    );
  }

  for (const file of fileArray.slice(0, remainingSlots)) {
    if (file.size <= 0) {
      warnings.push(`File "${file.name}" kosong dan dilewati.`);
      continue;
    }
    if (file.size > MAX_CHAT_FILE_BYTES) {
      warnings.push(`File "${file.name}" melebihi batas maksimal 15 MB.`);
      continue;
    }
    const base64Data = await fileToBase64(file);
    attachments.push({
      fileName: file.name,
      mimeType: file.type || 'application/octet-stream',
      base64Data,
      fileSizeBytes: file.size,
    });
  }

  return { attachments, warnings };
}
