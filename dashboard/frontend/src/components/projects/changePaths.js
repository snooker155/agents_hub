/**
 * A changed file's path inside its repository. The project's changes
 * (`GET /api/projects/{id}/changes`) name a file as the Files tab shows it,
 * under its repository's folder; a commit names it from the repository's
 * root (`paths` of `POST /api/projects/{id}/git/commit` and `/git/publish`).
 *
 * @param {object} file    `{path, repository, old_path}` of the changes list.
 * @param {string} [path]  which of its paths: the one now, or `file.old_path`.
 */
export const pathInRepository = (file, path = file.path) => (
  file.repository && path.startsWith(`${file.repository}/`) ? path.slice(file.repository.length + 1) : path);
