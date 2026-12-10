import { useEffect, useState } from 'react';

// The Artifacts panel's switch, Files (what each file holds now) or Diff
// (what the runs changed): Files unless the person picked Diff, and the pick
// survives leaving the page. Shared by the Chat page and a flow's chat.
const ARTIFACTS_MODE_KEY = 'agent_hub_chat_artifacts_mode';

export function useArtifactsMode() {
  const [mode, setMode] = useState(() => {
    try { return localStorage.getItem(ARTIFACTS_MODE_KEY) === 'diff' ? 'diff' : 'content'; } catch { return 'content'; }
  });
  useEffect(() => {
    try { localStorage.setItem(ARTIFACTS_MODE_KEY, mode); } catch { /* storage unavailable */ }
  }, [mode]);
  return [mode, setMode];
}

// How the Artifacts column of the Chat page is laid out: `feed`, every file
// one after another, each with its start (a long one opens whole in a modal);
// or `split`, a list beside the one open item. Feed unless the person picked
// the list, and the pick survives leaving the page.
const ARTIFACTS_LAYOUT_KEY = 'agent_hub_chat_artifacts_layout';

export function useArtifactsLayout() {
  const [layout, setLayout] = useState(() => {
    try { return localStorage.getItem(ARTIFACTS_LAYOUT_KEY) === 'split' ? 'split' : 'feed'; } catch { return 'feed'; }
  });
  useEffect(() => {
    try { localStorage.setItem(ARTIFACTS_LAYOUT_KEY, layout); } catch { /* storage unavailable */ }
  }, [layout]);
  return [layout, setLayout];
}
