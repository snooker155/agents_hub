// The row and bubble classes of a chat message, at full size (the Chat page, a
// page-wide conversation) and compact (a chat in a side column, where an avatar
// gutter and a 72% bubble would leave the text a third of the column).
// Shared by MessageBubble and BuildMessage so the two views keep one shape.
// An answer on a phone is no bubble: the text on the page, from edge to
// edge of the transcript, with no frame, surface or shadow of its own (a
// prompt keeps its bubble, which is what tells the two apart there). Forced,
// since the dark theme repaints a bubble's surface and shadow by its classes
// (theme.css). `plainFooter` puts the files field at its foot back inside
// the text's width, the bubble's padding being gone, and takes the rule
// over it away: with no bubble to divide, the files simply follow the text.
const PLAIN_ON_PHONE = 'max-sm:!border-0 max-sm:!bg-transparent max-sm:!shadow-none max-sm:!rounded-none max-sm:!px-0 max-sm:!py-0';
const PLAIN_FOOTER_ON_PHONE = 'max-sm:!mx-0 max-sm:!mb-0 max-sm:!px-0 max-sm:!pb-0 max-sm:!border-t-0 max-sm:!pt-0';

export const BUBBLE_SIZES = {
  // `footer`: the files field at the foot of a bubble, edge to edge under a
  // dividing line (the negative margins undo the bubble's own padding).
  full: {
    row: 'flex gap-3 mb-6 mx-2',
    bubble: 'max-w-[88%] sm:max-w-[72%] text-base px-4 py-3 rounded-2xl',
    footer: '-mx-4 -mb-3 mt-3 px-4 pt-2 pb-3',
    // On a phone: no avatars, and answers and prompts take the whole width,
    // in every chat. In a narrow transcript (index.css, the chat-transcript
    // container) the same.
    avatar: 'max-sm:hidden chat-narrow-hide',
    reply: 'max-sm:flex-1 max-sm:max-w-full chat-narrow-fill',
    prompt: 'max-sm:flex-1 max-sm:max-w-full chat-narrow-fill',
    plain: PLAIN_ON_PHONE,
    plainFooter: PLAIN_FOOTER_ON_PHONE,
  },
  // On a phone a side column is the whole screen, so a compact chat there
  // takes the full size, as the Chat page does on a phone.
  compact: {
    row: 'flex gap-2 mb-3 max-sm:mb-6',
    bubble: 'max-w-[94%] text-sm px-3 py-2 rounded-xl max-sm:text-base max-sm:px-4 max-sm:py-3 max-sm:rounded-2xl',
    footer: '-mx-3 -mb-2 mt-2 px-3 pt-1.5 pb-2 max-sm:-mx-4 max-sm:-mb-3 max-sm:mt-3 max-sm:px-4 max-sm:pt-2 max-sm:pb-3',
    avatar: '',
    reply: 'max-sm:flex-1 max-sm:max-w-full',
    prompt: 'max-sm:flex-1 max-sm:max-w-full',
    plain: PLAIN_ON_PHONE,
    plainFooter: PLAIN_FOOTER_ON_PHONE,
  },
};

// The name under an answer's avatar: wrapped to the avatar column's width,
// a word longer than the column broken inside it, three lines at most (the
// whole name on hover).
export const AVATAR_NAME_CLS = 'w-full text-[9px] text-gray-400 font-medium text-center leading-tight break-words [overflow-wrap:anywhere] line-clamp-3';
