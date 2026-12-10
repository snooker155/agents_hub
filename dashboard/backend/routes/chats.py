"""
Chats API — the conversations on the main Chat page.

The Chat page kept its history in the browser's ``localStorage``. That made the
central thing the service produces the one thing it did not store: clearing site
data wiped it, a second device never saw it, and once the quota was reached the
oldest conversations were dropped without telling anyone. These endpoints put
chats where tasks, runs and sessions already are — the shared database, via
:mod:`common.chat_store`.

The browser remains the author of a conversation's shape (it is what renders the
bubbles), so a write replaces the whole document rather than patching it. The
endpoints are therefore few and blunt: list without transcripts, read one with
its transcript, replace one, delete one, and a one-time import for the history a
browser is still holding from before this existed. One endpoint does patch: the
chat list renames a conversation or moves it to a project from its row, without
having loaded the transcript a replace would need.
"""
from __future__ import annotations

import asyncio
import logging
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Header, HTTPException, Request
from pydantic import BaseModel, Field

from common import access, chat_store, identity, live_runs

router = APIRouter(prefix="/api/chats", tags=["chats"])
log = logging.getLogger(__name__)


def _chat_visible(principal, chat: Dict[str, Any]) -> bool:
    """Whether this principal may see one stored chat.

    Two rules stack: the chat's workspace must be visible to the caller (see
    common/access.py), and — because a chat additionally carries a personal
    ``owner`` (docs/identity.md, "What a record remembers") — the caller must
    be that owner, an admin, or the chat must be one of the system's own
    (``owner`` empty or ``local``, written before identity existed or by
    something other than a signed-in person).
    """
    return (access.can_see_workspace(principal, chat.get("workspace"))
            and access.owner_or_admin(principal, chat.get("owner")))


def _require_chat_visible(request: Request, chat: Dict[str, Any]) -> None:
    principal = identity.request_principal(request)
    if not _chat_visible(principal, chat):
        raise HTTPException(status_code=403, detail="Chat not visible to this account")


class ChatIn(BaseModel):
    """One conversation as the browser holds it.

    Deliberately open: the bubbles carry whatever the renderer needs (token
    tallies, tool calls, touched files, a view id), and pinning that shape here
    would mean a schema change every time the chat surface grows a field. The
    id is the contract; the rest is the client's document.
    """

    id: str = Field(..., min_length=1)
    title: Optional[str] = None
    workspace: Optional[str] = None
    project_id: Optional[str] = None
    agent_id: Optional[str] = None
    flow_id: Optional[str] = None
    team_id: Optional[str] = None
    target_mode: Optional[str] = None
    origin: Optional[str] = None
    created_at: Optional[str] = None
    messages: List[Dict[str, Any]] = []

    model_config = {"extra": "allow"}


class ChatDetailsIn(BaseModel):
    """What the chat list changes about a conversation from its row's menu.
    A field left out stays as it is; ``project_id`` null takes the chat out of
    its project."""

    title: Optional[str] = Field(default=None, max_length=300)
    project_id: Optional[str] = None


class ImportIn(BaseModel):
    chats: List[Dict[str, Any]] = []


class TitleIn(BaseModel):
    message: str = Field(..., min_length=1)
    reply: str = ""
    agent_id: Optional[str] = None


@router.get("")
async def list_chats(
    request: Request,
    workspace: Optional[str] = None,
    limit: int = 200,
    offset: int = 0,
):
    """Every conversation, newest first, **without** its messages.

    The sidebar draws a title and a time per row; shipping every transcript to
    draw it would reproduce the problem this store exists to solve, one page
    load at a time. The transcript arrives when a chat is opened.

    A request naming no workspace used to come back with every chat in the
    database, on the theory that a request that names no workspace is open to
    any signed-in account (common/auth.py). That theory is about the
    workspace as ``authorize`` sees it, not about the individual chat, so the
    page is additionally narrowed here to what the caller can see: their own
    chats, and the system's, in workspaces they belong to. A no-op outside
    ``multi`` mode. Filtering happens after the page is fetched, so ``total``
    still counts the unfiltered set — a caller who is member of every
    workspace involved sees no discrepancy, and one who is not sees a page
    that may read as short of its stated total.
    """
    page = chat_store.list_chats(workspace=workspace, limit=limit, offset=offset)
    principal = identity.request_principal(request)
    items = [c for c in page["items"] if _chat_visible(principal, c)]
    # The caller's conversations with the Assistant, as text, on the first
    # page and in the same newest-first order. The page continues one through
    # /api/assistant; this router never writes them.
    if offset == 0:
        threads = _assistant_threads(workspace)
        if threads:
            items = sorted(items + threads, reverse=True,
                           key=lambda c: str(c.get("updated_at") or c.get("created_at") or ""))
    return {**page, "items": items}


def _assistant_threads(workspace: Optional[str] = None) -> List[Dict[str, Any]]:
    """The caller's assistant threads for the list. Each stays in the
    workspace it started in: a workspace shows its own, ``default`` (or no
    workspace) shows them all, each naming its workspace."""
    try:
        from routes.assistant import chat_threads
        threads = chat_threads()
    except Exception:  # noqa: BLE001 - the Chat page's own list stands without them
        log.warning("chats: could not list the assistant threads", exc_info=True)
        return []
    if not workspace or workspace == "default":
        return threads
    return [t for t in threads if t.get("workspace") == workspace]


def _assistant_thread(chat_id: str) -> Optional[Dict[str, Any]]:
    from routes.assistant import CHAT_ID_PREFIX, chat_thread
    if not chat_id.startswith(CHAT_ID_PREFIX):
        return None
    thread = chat_thread(chat_id)
    if thread is None:
        raise HTTPException(status_code=404, detail="Chat not found")
    return thread


def _refuse_assistant_write(chat_id: str) -> None:
    from routes.assistant import CHAT_ID_PREFIX
    if chat_id.startswith(CHAT_ID_PREFIX):
        raise HTTPException(status_code=409, detail={
            "code": "read_only",
            "message": "A conversation with the Assistant is continued through /api/assistant, "
                       "on the Assistant page or the Chat page; here it can only be renamed or deleted."})


def _is_assistant_thread(chat_id: str) -> bool:
    from routes.assistant import CHAT_ID_PREFIX
    return chat_id.startswith(CHAT_ID_PREFIX)


@router.get("/search")
async def search_chats(request: Request, q: str = "", workspace: Optional[str] = None,
                       limit: int = 50):
    """The conversations whose title or messages hold ``q``, newest first,
    without transcripts; a message hit carries the text around it (``match``).
    Only the chats the caller may see (:func:`_chat_visible`), the same as
    the list."""
    principal = identity.request_principal(request)
    return await asyncio.to_thread(chat_store.search_chats, q, workspace=workspace, limit=limit,
                                   keep=lambda chat: _chat_visible(principal, chat))


@router.post("/suggest-title")
async def suggest_title(payload: TitleIn):
    """A title for a new conversation, named by the model of ``agent_id``
    from its first message and the start of the answer (chat/titles.py).
    ``{"title": null}`` when no model answers: the page keeps the title it has.
    Nothing is stored here; the page saves the title with the conversation."""
    from chat.titles import suggest_title as name_chat
    return {"title": await name_chat(payload.message, payload.reply, payload.agent_id)}


@router.get("/running")
async def list_running_chats(request: Request):
    """The stored conversations the caller can see that are being answered now.

    Whoever started the turn: this tab, another tab or device, Telegram, an
    agent writing to its inbox. The Chat page marks them in its list and asks
    again on every ``chat_turns.changed`` (chat/broadcast.py
    announce_running_change).
    """
    principal = identity.request_principal(request)
    running = []
    for chat_id in dict.fromkeys(live_runs.running_conversations()):
        chat = chat_store.get_chat(chat_id)
        if chat is not None and _chat_visible(principal, chat):
            running.append(chat_id)
    return {"conversations": running}


@router.get("/{chat_id}/background")
async def get_background_runs(chat_id: str, request: Request):
    """The flows, loops and teams the agent started from this chat that are
    still going: what each is, how far it has got (a flow's nodes passed of
    its longest way to the end, a loop's iteration and score, a team's members
    at work) and the channels it streams on. The composer lists them; the
    chat reloads this on ``flow_runs`` / ``loop_runs`` / ``team_runs``
    changes (chat/background_runs.py). A stored chat the caller may not see
    answers 403, like reading it."""
    import asyncio
    from chat.background_runs import for_conversation
    chat = chat_store.get_chat(chat_id)
    if chat is not None:
        _require_chat_visible(request, chat)
    return {"runs": await asyncio.to_thread(for_conversation, chat_id)}


@router.get("/{chat_id}/live")
async def get_live_turn(chat_id: str, request: Request):
    """The turn this conversation is in the middle of, if there is one.

    A browser that opens a chat while it is being answered has missed the tokens
    that already went past, and the channel only carries what comes next. This
    is the catch-up: what has been said so far, so the live view can start from
    the middle of the answer instead of from the middle of a word.

    ``{"turn": null}`` for a conversation that is idle, which is the common case
    and not an error.
    """
    chat = chat_store.get_chat(chat_id)
    if chat is not None:
        _require_chat_visible(request, chat)
    return {"turn": live_runs.by_conversation(chat_id)}


@router.get("/{chat_id}")
async def get_chat(chat_id: str, request: Request):
    """One conversation with its full transcript."""
    thread = _assistant_thread(chat_id)
    if thread is not None:
        return thread
    chat = chat_store.get_chat(chat_id)
    if chat is None:
        raise HTTPException(status_code=404, detail="Chat not found")
    _require_chat_visible(request, chat)
    return chat


@router.put("/{chat_id}")
async def save_chat(request: Request, chat_id: str, payload: ChatIn,
                    x_client_id: Optional[str] = Header(default=None)):
    """Create or replace one conversation.

    The save is announced on the conversation's own channel, carrying the id of
    the client that made it. Another tab or device with this chat open reloads
    it; the writer recognises its own id and does not. The announcement is
    per-conversation on purpose: a global "chats changed" would make every open
    tab refetch its whole list on every keystroke-driven save.
    """
    if payload.id != chat_id:
        raise HTTPException(status_code=400, detail="Chat id mismatch")
    _refuse_assistant_write(chat_id)
    # Replacing a conversation is gated like reading it: somebody who cannot
    # see another person's chat cannot overwrite it by knowing its id either.
    existing = chat_store.get_chat(chat_id)
    if existing is not None:
        _require_chat_visible(request, existing)
    stored = chat_store.save_chat(payload.model_dump())
    await _announce_save(chat_id, x_client_id)
    return stored


@router.patch("/{chat_id}")
async def set_chat_details(request: Request, chat_id: str, payload: ChatDetailsIn,
                           x_client_id: Optional[str] = Header(default=None)):
    """Rename one conversation or move it to a project, the rest of it kept.

    For the chat list, which holds a conversation without its transcript and
    so cannot replace it. Returns the conversation as the list holds it.
    Announced like a save, so another tab with it open takes the change in.

    A conversation with the Assistant takes a title only: it is the person's
    own and no project's.
    """
    if _is_assistant_thread(chat_id):
        if "project_id" in payload.model_fields_set:
            raise HTTPException(status_code=400,
                                detail="A conversation with the Assistant is not moved to a project")
        title = (payload.title or "").strip()
        if not title:
            raise HTTPException(status_code=400, detail="A chat's title cannot be empty")
        from routes.assistant import rename_chat_thread
        renamed = rename_chat_thread(chat_id, title)
        if renamed is None:
            raise HTTPException(status_code=404, detail="Chat not found")
        await _announce_save(chat_id, x_client_id)
        return renamed
    chat = chat_store.get_chat(chat_id)
    if chat is None:
        raise HTTPException(status_code=404, detail="Chat not found")
    _require_chat_visible(request, chat)
    changes: Dict[str, Any] = {}
    if "title" in payload.model_fields_set:
        title = (payload.title or "").strip()
        if not title:
            raise HTTPException(status_code=400, detail="A chat's title cannot be empty")
        changes["title"] = title
    if "project_id" in payload.model_fields_set:
        project_id = (payload.project_id or "").strip() or None
        if project_id:
            from projects.storage import ProjectStore
            project = ProjectStore().get(project_id)
            if project is None:
                raise HTTPException(status_code=404, detail="Project not found")
            # A project is a workspace's, and so is a chat: a chat scoped to
            # another workspace's project would run its turns in one
            # workspace against the files of another.
            if (project.workspace or "default") != (chat.get("workspace") or "default"):
                raise HTTPException(status_code=400,
                                    detail="The project is in another workspace than the chat")
        changes["project_id"] = project_id
    stored = chat_store.set_details(chat_id, changes)
    if stored is None:
        raise HTTPException(status_code=404, detail="Chat not found")
    if changes:
        await _announce_save(chat_id, x_client_id)
    return stored


async def _announce_save(chat_id: str, origin_client: Optional[str]) -> None:
    from chat.broadcast import channel_for
    from common.session_broker import broker

    channel = channel_for(chat_id)
    if not channel or not broker.has_subscribers(channel):
        return
    try:
        await broker.apublish(channel, {"type": "chat_saved", "chat_id": chat_id,
                                        "conversation_id": chat_id,
                                        "origin_client": origin_client})
    except Exception:  # noqa: BLE001 - best-effort step, the request goes on without it
        log.debug("_announce_save: best-effort step failed", exc_info=True)


@router.delete("/{chat_id}")
async def delete_chat(chat_id: str, request: Request):
    """Drop one conversation. Its runs stay in the ledger.

    One with the Assistant too: a past one is deleted, the live one dropped
    so the next turn starts a new one (409 ``busy`` while a turn runs in it).
    """
    if _is_assistant_thread(chat_id):
        from routes.assistant import delete_chat_thread
        done = delete_chat_thread(chat_id)
        if done is None:
            raise HTTPException(status_code=404, detail="Chat not found")
        if not done:
            raise HTTPException(status_code=409, detail={
                "code": "busy", "message": "A turn is still running in this conversation: wait for it or stop it."})
        return {"deleted": True}
    chat = chat_store.get_chat(chat_id)
    if chat is None:
        raise HTTPException(status_code=404, detail="Chat not found")
    _require_chat_visible(request, chat)
    if not chat_store.delete_chat(chat_id):
        raise HTTPException(status_code=404, detail="Chat not found")
    return {"deleted": True}


@router.post("/import")
async def import_chats(payload: ImportIn):
    """Adopt the conversations a browser still holds in ``localStorage``.

    Runs once per browser profile. Ids already stored are skipped rather than
    overwritten — the stored copy may have moved on from the browser's snapshot.
    """
    return chat_store.import_chats(payload.chats)


__all__ = ["router"]
