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

Not done yet: making transcripts automatically for every recording, and AI
summaries of calls. Both need a decision about cost and about which AI
service the platform is allowed to send calls to.
