/**
 * Self diagnostics (doctor) and the system workspace: a separate module for
 * the same reason api/code.js is, this whole surface belongs to the "feature
 * 3" panel on the Health page rather than to the general health snapshot in
 * api/index.js.
 */
import api from './index';

// A structured self check, distinct from the plain up/down snapshot at
// GET /api/health: each entry carries its own status, a human summary, an
// optional detail map, and a doc anchor to read more.
export const getDoctor = () => api.get('/health/doctor');

// The system workspace: its clone state, its scheduled loop and its recent
// branches. 404s when SYSTEM_WORKSPACE is off — callers read e.response.status.
export const getSystem = () => api.get('/system');

// Re-clone / re-sync the system workspace's repo. Returns the clone object.
export const syncSystem = () => api.post('/system/sync');

// Turn the recurring loop on or off and set its interval. Returns the loop
// object.
export const setSystemSchedule = (enabled, everyHours) =>
  api.post('/system/schedule', { enabled, every_hours: everyHours });

// Delete branches older than the given number of days. Returns the deleted
// branch names.
export const pruneSystemBranches = (olderThanDays) =>
  api.post('/system/prune', { older_than_days: olderThanDays });

// The branches list on its own, for a refresh after sync/prune without
// refetching the whole /system payload.
export const getSystemBranches = () => api.get('/system/branches');

// ---- Versions of the hub itself (docs/releases.md) ----
// The Deploy tab of the system workspace's project: build a version from a
// branch of the copy, preview it on a subdomain, make it primary, roll back.

// The configuration, the versions, which is primary, the switch in progress
// and the history. `role` is 'preview' on a hub that is itself a preview.
export const getReleases = () => api.get('/system/releases');

// { enabled, domain, tls: 'off' | 'auto' | 'internal', http_port, https_port,
//   acme_email, preview_auth }. Turning it on starts the edge.
export const configureReleases = (config) => api.put('/system/releases/config', config);

// The branches of the copy a version can be built from.
export const getReleaseRefs = () => api.get('/system/releases/refs');

// Build a version from a branch or a commit and start its preview. Answers
// at once; the status moves on while the page polls. `firstRun` is how the
// preview opens: 'skip', as a hub already set up, or 'setup', on the first
// setup, as a new installation does.
export const createRelease = (ref, firstRun = 'skip') => api.post('/system/releases', { ref, first_run: firstRun });

// `firstRun`: 'skip' or 'setup', as above; without it the preview's first
// setup is left as its data has it.
export const startReleasePreview = (id, firstRun) =>
  api.post(`/system/releases/${id}/start`, firstRun ? { first_run: firstRun } : {});
export const stopReleasePreview = (id) => api.post(`/system/releases/${id}/stop`);
export const removeRelease = (id) => api.delete(`/system/releases/${id}`);

// source: 'build' | 'backend' | 'web'
export const getReleaseLogs = (id, source = 'build', tail = 200) =>
  api.get(`/system/releases/${id}/logs`, { params: { source, tail } });

// What making `target` (a version id, or 'base') the primary would do:
// { allowed, reason, kind: 'promote' | 'rollback', data_loss, snapshot_at, ... }.
export const getReleasePlan = (target) => api.get('/system/releases/plan', { params: { target } });

// Make a version (or 'base') the primary. The hub that answers is replaced a
// moment later, so the calls that follow may fail until the new one is up.
export const switchRelease = (target, confirmDataLoss = false) =>
  api.post('/system/releases/switch', { target, confirm_data_loss: confirmDataLoss });
