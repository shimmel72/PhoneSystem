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
 * Telnyx takes them apart. Its field is `from_email`, and a value in the
 * shape people write -- `Skyway <no-reply@example.com>` -- comes back as
 * "from_email has invalid format", which reads as a problem with the domain
 * and is a problem with the angle brackets. So the address goes alone in
 * `from_email`, and the name, when there is one, in `from_name`.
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
    type: attachment.contentType ?? 'application/octet-stream',
  };
}

/** The whole request. `from` is MAIL_FROM, in either shape people write it. */
export function telnyxBody(message, from) {
  const sender = telnyxFrom(from);
  return {
    from_email: sender.address,
    ...(sender.name ? { from_name: sender.name } : {}),
    to: [].concat(message.to ?? []),
    ...(message.cc ? { cc: [].concat(message.cc) } : {}),
    ...(message.bcc ? { bcc: [].concat(message.bcc) } : {}),
    ...(message.replyTo ? { reply_to: [].concat(message.replyTo) } : {}),
    subject: message.subject ?? '',
    // `text_body` and `html_body`, which is what Telnyx documents -- not
    // the `text` and `html` nodemailer uses. Getting this wrong sends a
    // message with an empty body that is accepted and delivered.
    ...(message.text ? { text_body: message.text } : {}),
    ...(message.html ? { html_body: message.html } : {}),
    ...(message.attachments?.length ? { attachments: message.attachments.map(telnyxAttachment) } : {}),
  };
}
