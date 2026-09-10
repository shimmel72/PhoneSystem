/**
 * How long an idle connection is held open, which decides whether a proxy in
 * front of this app returns 502s at random.
 *
 * ---------------------------------------------------------------------------
 * The race
 * ---------------------------------------------------------------------------
 *
 * A reverse proxy with upstream keep-alive holds idle connections to this app
 * and reuses them. Node closes an idle keep-alive connection after
 * `keepAliveTimeout`, which defaults to *five seconds*. nginx's upstream
 * keepalive idle default is 60 seconds; a Cloudflare tunnel and an AWS load
 * balancer are both 60 as well.
 *
 * So the proxy believes it holds a usable socket for another fifty-five
 * seconds after this app has stopped agreeing. Send a request into that window
 * and it lands on a connection being closed underneath it: the proxy sees the
 * reset, has no response to pass on, and answers 502 Bad Gateway. Nothing is
 * logged here, because from this side nothing went wrong -- an idle socket was
 * closed on schedule.
 *
 * It is a race, so it is intermittent, and it is worst exactly where it is
 * most visible: a burst of requests after an idle period. A landing page that
 * fires six tiles at once on first sign-in is the ideal shape for it, and
 * "some tiles say 502 and different ones each reload" is what it looks like.
 *
 * ---------------------------------------------------------------------------
 * The rule
 * ---------------------------------------------------------------------------
 *
 * The proxy must give up on an idle connection *before* the app does. That
 * ordering is the whole fix, and it only has one safe direction: this app
 * cannot know what the proxy in front of it is set to, so it holds on longer
 * than any of the usual values rather than trying to match one.
 *
 * 80 seconds clears nginx's 60-second upstream default, its 75-second client
 * default, and the 60 used by Cloudflare and by ALBs, with margin. A
 * deployment behind something more patient raises KEEPALIVE_TIMEOUT_MS; there
 * is no value that is too high for correctness, only for socket count.
 *
 * `headersTimeout` has to exceed `keepAliveTimeout`. It is measured from the
 * moment a connection is accepted, so setting it lower means a socket that
 * waited out the keep-alive window is killed for slow headers it was never
 * given a chance to send.
 */

/** Above every proxy default this is likely to sit behind. */
export const DEFAULT_KEEPALIVE_MS = 80_000;

/**
 * `{ keepAliveTimeout, headersTimeout }` for the HTTP server.
 *
 * Clamped rather than trusted: a keep-alive shorter than the proxy's is the
 * bug this exists to prevent, and someone setting it to 1000 to "free sockets
 * faster" would reintroduce it in the one place nobody would look again.
 */
export function serverTimeouts(env = process.env) {
  const asked = Number(env.KEEPALIVE_TIMEOUT_MS);
  const keepAliveTimeout =
    Number.isFinite(asked) && asked > 0 ? Math.max(asked, DEFAULT_KEEPALIVE_MS) : DEFAULT_KEEPALIVE_MS;

  return {
    keepAliveTimeout,
    // Always above, never equal: equal is still a race, just a narrower one.
    headersTimeout: keepAliveTimeout + 1_000,
    // Whether the operator's own value was raised to the floor, so boot can
    // say so rather than silently disagreeing with the configuration file.
    clamped: Number.isFinite(asked) && asked > 0 && asked < DEFAULT_KEEPALIVE_MS ? asked : null,
  };
}

/**
 * Applies them, and says what it did.
 *
 * Announced at boot because the symptom this prevents appears at the proxy and
 * never in this app's log -- so if it ever comes back, the first question is
 * "what is the app holding connections for", and the answer should be in the
 * same place as everything else about how this node started.
 */
export function applyServerTimeouts(server, env = process.env, log = console.log) {
  const { keepAliveTimeout, headersTimeout, clamped } = serverTimeouts(env);
  server.keepAliveTimeout = keepAliveTimeout;
  server.headersTimeout = headersTimeout;

  if (clamped !== null) {
    log(
      `[api] KEEPALIVE_TIMEOUT_MS=${clamped} is below the ${DEFAULT_KEEPALIVE_MS}ms floor and was raised: `
        + 'a shorter idle timeout than the proxy in front of this app is what causes random 502s.',
    );
  }
  log(`[api] idle connections held for ${keepAliveTimeout}ms -- keep your proxy's below that`);
  return { keepAliveTimeout, headersTimeout };
}
