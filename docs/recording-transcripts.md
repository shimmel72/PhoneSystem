# Transcripts of call recordings

An account can let its people turn a call recording into text.

- **Turn it on:** Call recordings → Settings → Transcripts → "Let people make
  a transcript of a recording". Off by default, and only the account itself
  can switch it (your staff cannot), as with letting its provider listen.
- **Make one:** open a recording and press **Make a transcript**. It takes
  about as long as a fraction of the call. The text is kept with the recording
  and is erased whenever the recording is deleted (by hand, by retention or
  from the archive). Each recording is transcribed once.
- **Who:** anybody who may play the recording. Somebody who may not play it
  (your staff, unless the account has let its provider listen) does not see
  the transcript either.
- **Where the audio goes:** to the platform's transcription service, the same
  one voicemail transcripts use (`TRANSCRIPTION_PROVIDER` in `server/.env`;
  see docs/sms.md and the voicemail settings). With no provider set, the
  button says so. Minutes are counted as transcription usage, like voicemail.
  If the service refuses, the person is told it failed; the service's own
  message goes only to the server's log.
- **Health information:** refused for an account in PHI mode unless that
  provider is listed in `BAA_PROVIDERS` (a signed agreement with it).
- The activity log records that a transcript was made and by whom, never the
  words.
- **How it is kept:** encrypted in the database with the platform's key, like a
  SIP password, and opened only as somebody who may play the recording reads it.

## Voicemail transcripts

The same service and the same rules. A voicemail's transcript is encrypted in
the database, shown to whoever may play the message (your staff, only if the
account has let its provider listen), and erased within about a minute of the
message being deleted in the portal, by retention, or after emailing. When a
message is deleted on the phone, its words are kept for a week, in case the
recording is only out of reach, and are then erased. The Voicemail page does not
show them while the recording is missing; the API does (`GET /api/voicemail/:id`).
If the text of a message was sent to a mobile, the outbox under text messages
keeps who rang and when, and not the words.

Transcripts from before the portal encrypted them are sealed by the portal
itself, 200 a minute, after the update. `node scripts/asterisk-doctor.mjs`
says **Transcripts at rest** and how many are left. A database backup made
before that still has them in the clear, and so may unused parts of the
database file until SQLite writes over them: let old backups expire, or delete
them, if that matters to you.

## Languages

Some speech models understand English only. Telnyx's default here
(`distil-whisper/distil-large-v2`) is one: a message left in Spanish comes back
as fluent English that nobody said. While such a model is in use, the voicemail
and recording pages say so next to the transcript, and so does the doctor. If
your callers speak other languages, set `TRANSCRIPTION_MODEL` in `server/.env`
to one that understands them (with Telnyx, `openai/whisper-large-v3-turbo`;
check its price with them) and restart the portal.

Not done yet: making transcripts automatically for every recording, and AI
summaries of calls. Both need a decision about cost and about which AI
service the platform is allowed to send calls to.
