/**
 * What kind of file a name and a mime type make, for the icon a file is
 * shown with: the icon itself and the tint of the tile it stands on, so a
 * list of files can be read by kind at a glance (the "All" page's Files tab,
 * components/workspace/WorkspaceAll.jsx).
 *
 * Decided by the extension first, since an agent's file often comes with a
 * guessed mime type (a `.rs` file as `application/rls-services+xml`); the
 * mime type settles what has no telling extension.
 */
import {
  File, FileArchive, FileAudio, FileCode, FileImage, FileJson, FileSpreadsheet, FileText, FileType, FileVideo,
} from 'lucide-react';
import { codeLanguageFor } from '../../lib/codeLanguage';

const KINDS = {
  image: { icon: FileImage, tile: 'bg-purple-50 text-purple-600' },
  video: { icon: FileVideo, tile: 'bg-pink-50 text-pink-600' },
  audio: { icon: FileAudio, tile: 'bg-pink-50 text-pink-600' },
  pdf: { icon: FileType, tile: 'bg-red-50 text-red-600' },
  sheet: { icon: FileSpreadsheet, tile: 'bg-emerald-50 text-emerald-600' },
  data: { icon: FileJson, tile: 'bg-amber-50 text-amber-600' },
  archive: { icon: FileArchive, tile: 'bg-orange-50 text-orange-600' },
  document: { icon: FileText, tile: 'bg-blue-50 text-blue-600' },
  code: { icon: FileCode, tile: 'bg-indigo-50 text-indigo-600' },
  other: { icon: File, tile: 'bg-gray-100 text-gray-500' },
};

const BY_EXTENSION = {
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', svg: 'image', bmp: 'image', ico: 'image', avif: 'image',
  mp4: 'video', mov: 'video', webm: 'video', mkv: 'video', avi: 'video',
  mp3: 'audio', wav: 'audio', ogg: 'audio', m4a: 'audio', flac: 'audio',
  pdf: 'pdf',
  csv: 'sheet', tsv: 'sheet', xls: 'sheet', xlsx: 'sheet', ods: 'sheet',
  json: 'data', jsonl: 'data', yaml: 'data', yml: 'data', toml: 'data', xml: 'data', ini: 'data', env: 'data',
  zip: 'archive', tar: 'archive', gz: 'archive', tgz: 'archive', bz2: 'archive', '7z': 'archive', rar: 'archive',
  md: 'document', markdown: 'document', txt: 'document', rtf: 'document', doc: 'document', docx: 'document', odt: 'document', log: 'document',
};

const BY_MIME_PREFIX = [
  ['image/', 'image'], ['video/', 'video'], ['audio/', 'audio'], ['application/pdf', 'pdf'],
  ['text/csv', 'sheet'], ['application/json', 'data'], ['application/zip', 'archive'], ['text/', 'document'],
];

/** The kind of a file: image, video, audio, pdf, sheet, data, archive, document, code or other. */
export function fileKindOf({ name, mime_type: mimeType } = {}) {
  const base = String(name || '').split('/').pop().toLowerCase();
  const ext = base.includes('.') ? base.split('.').pop() : '';
  if (BY_EXTENSION[ext]) return BY_EXTENSION[ext];
  if (codeLanguageFor(base)) return 'code';
  const mime = String(mimeType || '');
  const hit = BY_MIME_PREFIX.find(([prefix]) => mime.startsWith(prefix));
  return hit ? hit[1] : 'other';
}

/** The icon of a file's kind and the classes of the tile it stands on. */
export function fileTypeLook(file) {
  return KINDS[fileKindOf(file)] || KINDS.other;
}
