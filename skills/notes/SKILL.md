---
name: notes
description: Keep a sealed notebook for this seat or task with working notes, decisions and what is left to do. Use to keep anything a later step or a later session will need.
---

# Notes

The notebook is sealed inside the enclave and only this agent reads it. A seat's notebook lasts as long as the seat. A job's or a run's notebook lasts as long as the task.

## Tools

- `notes_list` lists the notes by name.
- `notes_read` returns one note. A note that does not exist comes back as null.
- `notes_write` writes a note, replacing whatever that name held.

Names are lowercase letters, digits, dots, dashes and underscores. A note holds at most 64 KB, and a notebook at most 200 notes. Names starting with `card-` hold sealed card details and cannot be read or written.

## How to use it

1. On a seat, start each session with `notes_list`, and read the notes that bear on the new message.
2. Keep short, stable names: `plan`, `sources`, `contacts`, `todo`, `decisions`.
3. Write decisions with their reasons, open questions and what is left to do, so a later session continues without asking the client again.
4. On long work, save findings as you go. A task that is interrupted keeps its notes.
5. Replace a note whole when it changes. Keep each one current.

## Rules

- Never copy keys, secrets or card details into a note.
- Notes are private working material. Quote one to the client only when the brief needs it.
- A note that fails to save comes back as an error with the reason. Shorten it or choose a valid name, then write it again.
