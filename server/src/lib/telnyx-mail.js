/**
 * The request Telnyx's email API takes, built from a nodemailer-shaped
 * message.
 *
 * Its own module with no imports, because two things build it: the mail
 * driver, and `scripts/telnyx-email.mjs`, which has to send exactly what the
 * portal sends -- a test message assembled by other code proves that other
 * code. The script runs under sudo, and importing the driver's module would
 * open the database on the way (through the recording service), which is
 * not something a test-mail script should do as root.
 */

/**
 * MAIL_FROM as the two things it is: an address, and a name to show.
 *
 * Learned from two refusals on a real account, in order. Sent as one string
 * in `from` -- `Skyway <no-reply@example.com>`, the shape people write --
 * Telnyx answered "from_email has invalid format": their name for the value
 * of `from`, failing on the angle brackets. Sent as `from_email` instead, it
 * answered "from, to, and subject (or template_id) are required", so the
 * field is `from` and it takes the address alone. The name goes beside it
 * in `from_name`, which the API ignored without complaint when it was sent
 * with the wrong field -- so it costs nothing if unsupported, and the driver
 * drops it and sends again if it is ever rejected by name.
 */
export function telnyxFrom(value) {
  const raw = String(value ?? '').trim();
  const angled = /^\s*(.*?)\s*<([^>]*)>\s*$/.exec(raw);
  const address = (angled ? angled[2] : raw).trim();
  const name = angled ? angled[1].trim().replace(/^"(.*)"$/, '$1') : '';
  return { address, name };
}

/**
 * One attachment, in the shape the API takes.
 *
 * The portal attaches two things -- a received fax as PDF and a voicemail as
 * audio -- and both arrive here as nodemailer attachments, which is a Buffer
 * or a string plus a name and a type.
 */
export function telnyxAttachment(attachment) {
  const content = Buffer.isBuffer(attachment.content)
    ? attachment.content
    : Buffer.from(String(attachment.content ?? ''), attachment.encoding || 'utf8');
  return {
    content: content.toString('base64'),
    filename: attachment.filename ?? 'attachment',
    // `content_type`, not the `type` nodemailer-like APIs take: under a name
    // Telnyx does not know, every fax and voicemail went out as a file of no
    // particular kind, which a mail reader will not open or play.
    content_type: attachment.contentType ?? 'application/octet-stream',
  };
}

/** The whole request. `from` is MAIL_FROM, in either shape people write it. */
export function telnyxBody(message, from) {
  const sender = telnyxFrom(from);
  return {
    from: sender.address,
    ...(sender.name ? { from_name: sender.name } : {}),
    to: [].concat(message.to ?? []),
    ...(message.cc ? { cc: [].concat(message.cc) } : {}),
    ...(message.bcc ? { bcc: [].concat(message.bcc) } : {}),
    // One address, not a list: the only field here that is.
    ...(message.replyTo ? { reply_to: [].concat(message.replyTo)[0] } : {}),
    subject: message.subject ?? '',
    // `text_body` and `html_body`, which is what Telnyx documents -- not
    // the `text` and `html` nodemailer uses. Getting this wrong sends a
    // message with an empty body that is accepted and delivered.
    ...(message.text ? { text_body: message.text } : {}),
    ...(message.html ? { html_body: message.html } : {}),
    ...(message.attachments?.length ? { attachments: message.attachments.map(telnyxAttachment) } : {}),
  };
}
