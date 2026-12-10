// The comment tools: what an authoring agent answers a comment pinned to the
// page with. A comment is the person's message to the agent about one element;
// the agent answers in that comment's thread. An agent never resolves a thread:
// only the person does.
import type { ToolDefinition } from './page-tools';
import { isRecord } from './is-record';

export const MAX_COMMENT_REPLY_CHARS = 4_000;

export const REPLY_COMMENT_TOOL: ToolDefinition = {
  name: 'reply_comment',
  description:
    'Answer a comment the person pinned to the page, in its thread. Each comment you are given names its threadId. ' +
    'Reply once per comment, when you have dealt with it: say briefly what you changed, or answer the question. ' +
    'Plain text, a few sentences at most. You can only answer threads this turn was given, and you never resolve one: the person does.',
  input_schema: {
    type: 'object',
    properties: {
      threadId: { type: 'string', description: 'The thread the comment is in, as the comment names it.' },
      text: { type: 'string', description: `Your answer, plain text, at most ${MAX_COMMENT_REPLY_CHARS} characters.` },
    },
    required: ['threadId', 'text'],
  },
};

export type ReplyCommentInput = { threadId: string; text: string };

// The tool's input, checked: null when it isn't a thread id and some text.
export function parseReplyCommentInput(input: unknown): ReplyCommentInput | null {
  if (!isRecord(input)) return null;
  const { threadId, text } = input;
  if (typeof threadId !== 'string' || threadId.trim() === '' || typeof text !== 'string') return null;
  return { threadId: threadId.trim(), text };
}

// --- an external agent's session ------------------------------------------------
//
// What @shimbrowser/mcp registers for an agent driving a session. While a
// session holds a shim or composition, the comments the person pins wait for
// that agent: it reads them with read_comments and answers each with
// reply_comment. Only a session in the Shim browser has comments.

export const COMMENT_TOOL_NAMES = ['read_comments', 'reply_comment'] as const;
export type CommentToolName = (typeof COMMENT_TOOL_NAMES)[number];

export function isCommentToolName(name: string): name is CommentToolName {
  return (COMMENT_TOOL_NAMES as readonly string[]).includes(name);
}

export const SESSION_COMMENT_TOOLS: Record<CommentToolName, ToolDefinition> = {
  read_comments: {
    name: 'read_comments',
    description:
      'Shim browser sessions only. Read the comments the person pinned to elements of this shim\'s site (or this ' +
      'composition\'s pages): each thread\'s page, the anchors of the element it is pinned to, its messages, and ' +
      'whether it is waiting for your answer. Comments the person writes while you hold the session wait for you: ' +
      'read them, deal with each (edit, preview, verify), then answer it with reply_comment. Reading changes nothing.',
    input_schema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['open', 'resolved', 'all'], description: 'Which threads: open (the default), resolved, or all.' },
      },
    },
  },
  reply_comment: {
    name: 'reply_comment',
    description:
      'Shim browser sessions only. Answer a comment thread read with read_comments: say briefly what you changed, ' +
      `or answer the question. Plain text, at most ${MAX_COMMENT_REPLY_CHARS} characters. It shows in the thread at ` +
      'once, under your name. Only open threads of this session\'s shim or composition; you never resolve a thread: ' +
      'the person does.',
    input_schema: {
      type: 'object',
      properties: {
        threadId: { type: 'string', description: 'The thread, as read_comments names it.' },
        text: { type: 'string', description: `Your answer, plain text, at most ${MAX_COMMENT_REPLY_CHARS} characters.` },
      },
      required: ['threadId', 'text'],
    },
  },
};
