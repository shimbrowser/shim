# Comments: `read_comments` and `reply_comment` (Shim browser sessions)

The person can pin a comment to an element of the page in Shim: a message to whoever is
authoring, about that element. While your session holds the shim or composition, the
comments they write wait for you instead of going to Shim's own agent.

- **`read_comments { status? }`** lists the threads, newest activity first: `open` (the
  default), `resolved` or `all`. Each has a `threadId`, the `page` it was written on, the
  `anchors` of the element it is pinned to (the ladder Shim found for it, strongest
  first), its `messages` (`from: "person"` or `"agent"`, oldest first) and
  `awaitingReply`: true when the person's last message has no answer yet. A shim session
  reads only the threads on its site. Reading changes nothing. Threads waiting for you
  come first. A read too long for one result keeps each thread's waiting comments, then
  as much of its conversation as fits: `messagesOmitted` says how many of the thread's
  messages it left out, and `threadsOmitted` how many threads. Answer what you were given
  and read again: what was left out is still waiting and comes first. A `commentTooLong` note means
  a waiting comment can't fit any result under your client's limit: pass it on to the person.
- Deal with each waiting comment as a request: edit the folder, `shim_preview`, verify
  (for a visual ask, `view_page`; the pins are never in your screenshots), and commit as
  usual.
- **`reply_comment { threadId, text }`** answers one thread, at once, under your name: a
  sentence or two on what you changed, or the answer to the question. Plain text, at most
  4000 characters. Answer every comment you dealt with, once. A reply to a resolved
  thread is refused (`resolved`); a thread that isn't this session's is `unknown-thread`.
- You never resolve a thread: the person does, in Shim.

Check `read_comments` when you open a session and again before you commit: the person can
pin more while you work. A headless session has no comments (`requires-shim-browser`).
