/**
 * Where a file a turn changed is, for the workspace's file routes.
 *
 * A turn names the file by `path`, relative to the folder the agent worked
 * in. That is the workspace's folder for an ordinary chat, but a project's
 * folder inside it for a chat in a project (tools/filesystem_langchain.py),
 * and the workspace does not know that path: asked for it, it has no such
 * file. The entry's `url` is the file's own page and names it for the
 * workspace: by its id in the file registry (`/artifacts?file=<id>`), or,
 * for a file the registry does not follow, by its path from the workspace's
 * folder (`/workspaces/<ws>?tab=files&file=<path>`). So the file is asked for
 * by what the link says, and by `path` only where there is no link (an entry
 * from before links, a deleted file).
 *
 * Returns what `getWorkspaceFileContent` takes: `{ fileId }` or a path from
 * the workspace's folder.
 */
export function artifactFileRef(artifact) {
  const url = String(artifact?.url || '');
  const query = url.includes('?') ? url.slice(url.indexOf('?') + 1).split('#')[0] : '';
  const named = query ? new URLSearchParams(query).get('file') : null;
  if (named) return url.startsWith('/artifacts') ? { fileId: named } : named;
  return artifact?.path || '';
}

/** The same as one string, for a key or an effect's dependency. */
export const artifactFileKey = (ref) => (typeof ref === 'string' ? ref : `id:${ref?.fileId || ''}`);
