/**
 * What the page does when the browser is back from a service: it asks for the
 * end of it, signed in as whoever has the page open. Answers the address the
 * page is at afterwards, or the refusal.
 *
 * `post` is (path, body) as that person. `secret` is what the window that
 * pressed Connect was given and kept.
 */
export async function finished(address, post, secret, { yes = true } = {}) {
  const finish = new URL(address, 'http://portal').searchParams.get('connect_finish');
  if (!finish) return address;
  let said = await post('/connectors/finish', { finish, window_secret: secret });
  // It names what was approved, and the person says yes to it (or, with `yes: false`, no).
  if (said.status === 200 && said.body.data.confirm) said = await post('/connectors/confirm', { confirm: said.body.data.confirm, connect: yes });
  return said.status === 200 ? address.replace(`connect_finish=${finish}`, String(new URLSearchParams(said.body.data))) : said;
}
